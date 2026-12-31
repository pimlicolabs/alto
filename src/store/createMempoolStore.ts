import { getUserOpHashes } from "@alto/executor"
import {
    type ConflictType,
    type EntryPointUserOpHashParam,
    type EntryPointUserOpInfoParam,
    type EntryPointUserOpInfosParam,
    type MempoolStore,
    type OutstandingStore,
    type ProcessingStore,
    type StoreType,
    createOutstandingQueue,
    createProcessingStore
} from "@alto/store"
import type { HexData32, UserOperation } from "@alto/types"
import type { Logger, Metrics } from "@alto/utils"
import * as sentry from "@sentry/node"
import type { Address } from "viem"
import type { AltoConfig } from "../createConfig"

const CONFLICT_REASONS: Record<ConflictType | "already_known", string> = {
    already_known: "Already known",
    conflicting_deployment:
        "AA10 invalid account deployment: Another deployment operation for this sender is already being processed",
    conflicting_nonce:
        "AA25 invalid account nonce: Another UserOperation with same sender and nonce is already being processed",
    conflicting_7702_auth:
        "AA10 sender already constructed: Sender already has an inflight EIP-7702 authorization"
}

export const createMempoolStore = ({
    config,
    metrics
}: { config: AltoConfig; metrics: Metrics }): MempoolStore => {
    const logger: Logger = config.getLogger(
        { module: "mempool-store" },
        {
            level: config.logLevel
        }
    )

    const storeHandlers: Map<
        Address,
        {
            outstanding: OutstandingStore
            processing: ProcessingStore
        }
    > = new Map()

    // Helper function to get store handlers for an entry point
    const getStoreHandlers = (entryPoint: Address) => {
        const handlers = storeHandlers.get(entryPoint)
        if (!handlers) {
            throw new Error(
                `No store handlers found for entry point ${entryPoint}`
            )
        }
        return handlers
    }

    for (const entryPoint of config.entrypoints) {
        const outstanding = createOutstandingQueue({
            config,
            entryPoint,
            logger
        })

        const processing = createProcessingStore({
            config,
            entryPoint
        })

        storeHandlers.set(entryPoint, {
            outstanding,
            processing
        })
    }

    const logRemoveOperation = (
        userOpHash: HexData32,
        storeType: StoreType,
        removed: boolean
    ) => {
        if (!removed) {
            logger.warn(
                { userOpHash, store: storeType },
                "tried to remove non-existent user op from mempool"
            )
            return
        }

        logger.debug(
            { userOpHash, store: storeType },
            "removed user op from mempool"
        )

        metrics.userOpsInMempool.labels({ status: storeType }).dec()
    }

    const logDumpOperation = (storeType: StoreType) => {
        logger.trace(
            {
                store: storeType
            },
            "dumping mempool"
        )
    }

    return {
        // Methods used for bundling
        popOutstanding: async (entryPoint: Address, count: number) => {
            try {
                const { outstanding } = getStoreHandlers(entryPoint)
                const poppedUserOps = await outstanding.pop(count)

                if (poppedUserOps.length > 0) {
                    logger.info(
                        { userOpHashes: getUserOpHashes(poppedUserOps) },
                        "popped userOps from outstanding"
                    )
                }

                return poppedUserOps
            } catch (err) {
                logger.error(
                    { err },
                    "Failed to pop from outstanding mempool, defaulting to empty array"
                )
                sentry.captureException(err)
                return []
            }
        },

        // State handling
        addOutstanding: async ({
            entryPoint,
            userOpInfos
        }: EntryPointUserOpInfosParam) => {
            const { outstanding } = getStoreHandlers(entryPoint)
            metrics.userOpsInMempool
                .labels({ status: "outstanding" })
                .inc(userOpInfos.length)
            try {
                await outstanding.add(userOpInfos)
            } catch (err) {
                logger.error({ err }, "Failed to add to outstanding mempool")
                sentry.captureException(err)
            }
        },
        removeOutstanding: async ({
            entryPoint,
            userOpHash
        }: EntryPointUserOpHashParam) => {
            try {
                const { outstanding } = getStoreHandlers(entryPoint)
                const removed = await outstanding.remove([userOpHash])
                logRemoveOperation(
                    userOpHash,
                    "outstanding",
                    removed.length > 0
                )
            } catch (err) {
                logger.error(
                    { err },
                    "Failed to remove from outstanding mempool"
                )
                sentry.captureException(err)
            }
        },
        dumpOutstanding: async (entryPoint: Address) => {
            const { outstanding } = getStoreHandlers(entryPoint)
            logDumpOperation("outstanding")
            return await outstanding.dumpLocal()
        },

        // Methods to mark/unmark userOps that are being processed.
        addProcessing: async ({
            entryPoint,
            userOpInfos
        }: EntryPointUserOpInfosParam) => {
            try {
                const { processing } = getStoreHandlers(entryPoint)
                await processing.addProcessing(userOpInfos)
            } catch (err) {
                logger.error({ err }, "Failed to track active userOps")
                sentry.captureException(err)
            }
        },
        addProcessingForSendNow: async ({
            entryPoint,
            userOpInfo
        }: EntryPointUserOpInfoParam) => {
            try {
                const { processing } = getStoreHandlers(entryPoint)
                const conflict =
                    await processing.addProcessingForSendNow(userOpInfo)
                return conflict
                    ? { valid: false, reason: CONFLICT_REASONS[conflict] }
                    : { valid: true }
            } catch (err) {
                // Inclusion matters more than catching a duplicate.
                logger.error(
                    { err, userOpHash: userOpInfo.userOpHash },
                    "Failed to claim userOp, sending it anyway"
                )
                sentry.captureException(err)
                return { valid: true }
            }
        },
        removeProcessing: async ({
            entryPoint,
            userOpInfos
        }: EntryPointUserOpInfosParam) => {
            try {
                const { processing } = getStoreHandlers(entryPoint)
                await processing.removeProcessing(userOpInfos)
            } catch (err) {
                logger.error({ err }, "Failed to untrack active userOps")
                sentry.captureException(err)
            }
        },

        // Check if the userOp is already in the mempool or conflicts with existing userOps.
        checkDuplicatesAndConflicts: async ({
            entryPoint,
            userOp,
            userOpHash
        }: {
            entryPoint: Address
            userOp: UserOperation
            userOpHash: HexData32
        }) => {
            const { outstanding, processing } = getStoreHandlers(entryPoint)

            const [isInOutstanding, isInProcessing, wouldConflict] =
                await Promise.all([
                    outstanding.contains(userOpHash),
                    processing.isProcessing(userOpHash),
                    processing.wouldConflict(userOp)
                ])

            // Check if already known (in outstanding or processing).
            if (isInOutstanding || isInProcessing) {
                return {
                    valid: false,
                    reason: CONFLICT_REASONS.already_known
                }
            }

            if (wouldConflict) {
                return { valid: false, reason: CONFLICT_REASONS[wouldConflict] }
            }

            return { valid: true }
        },

        popConflictingOustanding: async ({
            entryPoint,
            userOp
        }: { entryPoint: Address; userOp: UserOperation }) => {
            try {
                const { outstanding } = getStoreHandlers(entryPoint)
                return await outstanding.popConflicting(userOp)
            } catch (err) {
                logger.error(
                    { err },
                    "Failed to popConflicting from outstanding mempool, defaulting to undefined"
                )
                sentry.captureException(err)
                return undefined
            }
        },

        validateSenderLimits: async ({
            entryPoint,
            userOp
        }: { entryPoint: Address; userOp: UserOperation }) => {
            const { outstanding } = getStoreHandlers(entryPoint)

            if (!outstanding.validateParallelLimit(userOp)) {
                return {
                    valid: false,
                    reason: "AA25 invalid account nonce: Maximum number of parallel user operations for that is allowed for this sender reached"
                }
            }

            if (!outstanding.validateQueuedLimit(userOp)) {
                return {
                    valid: false,
                    reason: "AA25 invalid account nonce: Maximum number of queued user operations reached for this sender and nonce key"
                }
            }

            return { valid: true }
        },

        // misc
        getQueuedOutstandingUserOps: async ({
            userOp,
            entryPoint
        }: {
            userOp: UserOperation
            entryPoint: Address
        }) => {
            const { outstanding } = getStoreHandlers(entryPoint)
            return await outstanding.getQueuedUserOps(userOp)
        },
        clearOutstanding: async (entryPoint: Address) => {
            const { outstanding } = getStoreHandlers(entryPoint)
            await outstanding.clear()
            logger.debug({ store: "outstanding" }, "cleared mempool")
        },

        // Flush all processing userOps for an entrypoint and return them
        flushProcessing: async (entryPoint: Address) => {
            const { processing } = getStoreHandlers(entryPoint)
            return await processing.flush()
        },

        // Clear all processing tracking state for an entrypoint
        clearAllProcessing: async (entryPoint: Address) => {
            const { processing } = getStoreHandlers(entryPoint)
            await processing.clearAllProcessing()
        }
    }
}
