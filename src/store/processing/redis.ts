import type { UserOpInfo, UserOperation } from "@alto/types"
import { isDeployment } from "@alto/utils"
import { Redis } from "ioredis"
import type { Address, Hex } from "viem"
import type { AltoConfig } from "../../createConfig"
import type { ConflictType } from "../types"
import { InMemoryProcessingStore } from "./memory"
import type { ProcessingStore } from "./types"

// Hybrid Redis + In-Memory Processing Store
//
// This store uses a dual-storage approach:
// 1. Redis Sets: Shared across all Alto instances for cross-instance conflict
//    detection. When multiple instances run in horizontal scaling mode, each
//    instance can check if a userOp would conflict with one being processed
//    by another instance.
// 2. Local In-Memory Store: Tracks only this instance's processing userOps.
//    On shutdown, we flush this local store to recover userOps that were
//    mid-processing and push them back to outstanding for another instance
//    to pick up. We can't use Redis alone for this because we'd pull userOps
//    being processed by other instances.
export class RedisProcessingStore implements ProcessingStore {
    private readonly redis: Redis

    // Redis Sets for conflict detection (shared across all instances)
    private readonly processingUserOpsSet: string
    private readonly processingSenderNonceSet: string
    private readonly processingDeploymentSet: string
    private readonly processingEip7702AuthSet: string

    // Local store for this instance's userOps (for shutdown recovery)
    private readonly localStore = new InMemoryProcessingStore()

    private encodeSenderNonceId(sender: Address, nonce: bigint): string {
        return `${sender}:${nonce}`
    }

    constructor({
        config,
        entryPoint,
        redisEndpoint
    }: {
        config: AltoConfig
        entryPoint: Address
        redisEndpoint: string
    }) {
        this.redis = new Redis(redisEndpoint)

        const redisPrefix = `${config.redisKeyPrefix}:${config.chainId}:${entryPoint}:processing`
        this.processingUserOpsSet = `${redisPrefix}:userOps`
        this.processingSenderNonceSet = `${redisPrefix}:senderNonce`
        this.processingDeploymentSet = `${redisPrefix}:deployment`
        this.processingEip7702AuthSet = `${redisPrefix}:eip7702Auth`
    }

    async addProcessing(userOpInfos: UserOpInfo[]): Promise<UserOpInfo[]> {
        const added = (
            await Promise.all(
                userOpInfos.map(async (userOpInfo) =>
                    (await this.tryAdd(userOpInfo)) ? [userOpInfo] : []
                )
            )
        ).flat()

        // Store locally for this instance's shutdown recovery
        await this.localStore.addProcessing(added)

        return added
    }

    // SADD returns 0 if the member is already in the set, so of several
    // instances adding the same nonce only one gets a 1.
    private async tryAdd({ userOpHash, userOp }: UserOpInfo): Promise<boolean> {
        const { sender, nonce } = userOp

        // Only one userOp at a time may hold these.
        const exclusive = [
            [
                this.processingSenderNonceSet,
                this.encodeSenderNonceId(sender, nonce)
            ]
        ]
        if (isDeployment(userOp)) {
            exclusive.push([this.processingDeploymentSet, sender])
        }

        const shared = [[this.processingUserOpsSet, userOpHash]]
        if (userOp.eip7702Auth) {
            shared.push([this.processingEip7702AuthSet, sender])
        }

        const entries = [...exclusive, ...shared]
        const multi = this.redis.multi()
        for (const [key, member] of entries) {
            multi.sadd(key, member)
        }
        const results = (await multi.exec()) ?? []
        const isNew = entries.map((_, i) => results[i]?.[1] !== 0)

        if (exclusive.every((_, i) => isNew[i])) {
            return true
        }

        // Undo only what this userOp added, the rest belongs to the other one.
        const undo = this.redis.multi()
        for (const [key, member] of entries.filter((_, i) => isNew[i])) {
            undo.srem(key, member)
        }
        await undo.exec()
        return false
    }

    async removeProcessing(userOpInfos: UserOpInfo[]): Promise<void> {
        if (userOpInfos.length === 0) return

        const multi = this.redis.multi()

        // Remove from local store
        await this.localStore.removeProcessing(userOpInfos)

        // Remove from Redis
        for (const userOpInfo of userOpInfos) {
            const { userOpHash, userOp } = userOpInfo
            const isDeploymentOp = isDeployment(userOp)
            const senderNonceId = this.encodeSenderNonceId(
                userOp.sender,
                userOp.nonce
            )

            multi.srem(this.processingUserOpsSet, userOpHash)
            multi.srem(this.processingSenderNonceSet, senderNonceId)

            if (isDeploymentOp) {
                multi.srem(this.processingDeploymentSet, userOp.sender)
            }

            if (userOp.eip7702Auth) {
                multi.srem(this.processingEip7702AuthSet, userOp.sender)
            }
        }

        await multi.exec()
    }

    async isProcessing(userOpHash: Hex): Promise<boolean> {
        const isMember = await this.redis.sismember(
            this.processingUserOpsSet,
            userOpHash
        )
        return isMember === 1
    }

    async wouldConflict(
        userOp: UserOperation
    ): Promise<ConflictType | undefined> {
        const senderNonceId = this.encodeSenderNonceId(
            userOp.sender,
            userOp.nonce
        )

        // Use MULTI for atomic read in single round trip
        const multi = this.redis.multi()
        multi.sismember(this.processingDeploymentSet, userOp.sender)
        multi.sismember(this.processingEip7702AuthSet, userOp.sender)
        multi.sismember(this.processingSenderNonceSet, senderNonceId)

        const results = await multi.exec()
        if (!results) return undefined

        const [deploymentResult, eip7702AuthResult, nonceResult] = results
        const hasDeployment = deploymentResult?.[1] === 1
        const hasEip7702Auth = eip7702AuthResult?.[1] === 1
        const hasNonce = nonceResult?.[1] === 1

        // Check deployment conflict
        if (isDeployment(userOp) && hasDeployment) {
            return "conflicting_deployment"
        }

        // Check EIP-7702 auth conflict
        if (userOp.eip7702Auth && hasEip7702Auth) {
            return "conflicting_7702_auth"
        }

        // Check nonce conflict
        if (hasNonce) {
            return "conflicting_nonce"
        }

        return undefined
    }

    async flush(): Promise<UserOpInfo[]> {
        const userOpInfos = await this.localStore.flush()

        // remove the local processing userOps from redis
        await this.removeProcessing(userOpInfos)

        return userOpInfos
    }

    async clearAllProcessing(): Promise<void> {
        await this.localStore.flush()

        await this.redis.del(
            this.processingUserOpsSet,
            this.processingSenderNonceSet,
            this.processingDeploymentSet,
            this.processingEip7702AuthSet
        )
    }
}
