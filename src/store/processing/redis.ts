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

    async addProcessing(userOpInfos: UserOpInfo[]): Promise<void> {
        if (userOpInfos.length === 0) return

        // Store locally for this instance's shutdown recovery
        await this.localStore.addProcessing(userOpInfos)

        // Store in Redis for cross-instance conflict detection
        const multi = this.redis.multi()

        for (const userOpInfo of userOpInfos) {
            const { userOpHash, userOp } = userOpInfo
            const isDeploymentOp = isDeployment(userOp)
            const senderNonceId = this.encodeSenderNonceId(
                userOp.sender,
                userOp.nonce
            )

            multi.sadd(this.processingUserOpsSet, userOpHash)
            multi.sadd(this.processingSenderNonceSet, senderNonceId)

            if (isDeploymentOp) {
                multi.sadd(this.processingDeploymentSet, userOp.sender)
            }

            if (userOp.eip7702Auth) {
                multi.sadd(this.processingEip7702AuthSet, userOp.sender)
            }
        }

        await multi.exec()
    }

    // SADD returns 0 if the member is already in the set, so only one caller
    // gets the claim.
    async claimForSendNow(userOp: UserOperation): Promise<boolean> {
        const { sender, nonce } = userOp
        const senderNonceId = this.encodeSenderNonceId(sender, nonce)

        if (
            (await this.redis.sadd(
                this.processingSenderNonceSet,
                senderNonceId
            )) === 0
        ) {
            return false
        }

        if (
            isDeployment(userOp) &&
            (await this.redis.sadd(this.processingDeploymentSet, sender)) === 0
        ) {
            await this.redis.srem(this.processingSenderNonceSet, senderNonceId)
            return false
        }

        return true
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
