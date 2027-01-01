import {
    type Address,
    type ApiVersion,
    ERC7769Errors,
    type ReferencedCodeHashes,
    RpcError,
    type StorageMap,
    type UserOpInfo,
    type UserOperation,
    type ValidationResult,
    sendUserOperationSchema
} from "@alto/types"
import { getAAError, scaleBigIntByPercent } from "@alto/utils"
import { type Hex, slice } from "viem"
import type { AltoConfig } from "../../createConfig"
import { getFilterOpsResult } from "../../executor/filterOpsAndEstimateGas"
import {
    getNonceKeyAndSequence,
    getUserOpHash,
    getViemEntryPointVersion,
    isVersion06
} from "../../utils/userop"
import { createMethodHandler } from "../createMethodHandler"
import {
    getBasePvgComponent,
    getDynamicPvgComponent,
    getFullGasLimitPvg,
    getL2PvgComponent
} from "../estimation/preVerificationGas"
import type { RpcHandler } from "../rpcHandler"

export const validateChainRules = async ({
    rpcHandler,
    userOp,
    entryPoint,
    config
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    config: AltoConfig
}): Promise<[boolean, string]> => {
    // Monad-specific validation
    if (config.chainType === "monad") {
        const { gasPriceManager } = rpcHandler
        const { publicClient } = config
        const senderCode = await publicClient.getCode({
            address: userOp.sender
        })

        const is7702Delegated =
            senderCode && slice(senderCode, 0, 3) === "0xef0100"

        if (is7702Delegated || userOp.eip7702Auth) {
            // Need to do a balance reserve check for 7702 userOps
            try {
                const userOpInfo = {
                    userOp,
                    userOpHash: getUserOpHash({
                        userOp,
                        entryPointAddress: entryPoint,
                        chainId: rpcHandler.config.chainId,
                        entrypointVersions: rpcHandler.config.entrypointVersions
                    }),
                    receivedAt: Date.now(),
                    submissionAttempts: 0
                }

                const userOpBundle = {
                    entryPoint,
                    version: getViemEntryPointVersion(
                        userOp,
                        entryPoint,
                        rpcHandler.config.entrypointVersions
                    ),
                    userOps: [userOpInfo],
                    submissionAttempts: 0
                }

                await getFilterOpsResult({
                    userOpBundle,
                    config,
                    networkBaseFee: await gasPriceManager.getBaseFee()
                })
            } catch {
                return [
                    false,
                    "Balance reserve error: userOp.sender needs atleast 10 MON at the end of transaction."
                ]
            }
        }
    }

    // Add more chain-specific validations here in the future

    return [true, ""]
}

// The preVerificationGas the userOp needs. With validate, the L2 fee inputs
// are the most lenient seen recently (the floor eth_sendUserOperation
// enforces). Without, they are the current ones, as used by
// eth_estimateUserOperationGas.
const getPvg = async ({
    rpcHandler,
    userOp,
    entryPoint,
    validate
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    validate: boolean
}): Promise<bigint> => {
    const { config, gasPriceManager } = rpcHandler

    if (config.chargesFullGasLimit) {
        // The chain charges the entire gasLimit, so PVG is calculated differently
        return await getFullGasLimitPvg({
            userOp,
            config,
            entryPoint,
            validate
        })
    }

    const [dynamicPvgComponent, l2PvgComponent] = await Promise.all([
        getDynamicPvgComponent({ userOp, entryPoint, config }),
        getL2PvgComponent({
            config,
            userOp,
            entryPoint,
            gasPriceManager,
            validate
        })
    ])
    const basePvgComponent = getBasePvgComponent({
        userOp,
        config,
        dynamicPvgComponent
    })
    return basePvgComponent + l2PvgComponent
}

const validatePvg = async ({
    apiVersion,
    rpcHandler,
    userOp,
    entryPoint,
    config,
    isBoosted = false
}: {
    apiVersion: ApiVersion
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    config: AltoConfig
    isBoosted?: boolean
}): Promise<[boolean, string]> => {
    // PVG validation is skipped for v1 and boosted userOperations, and in
    // emergency mode where the L2 fee inputs come from RPC reads that may be
    // stale, slow, or replaced by the emergency fallback.
    if (apiVersion === "v1" || isBoosted || config.emergencyMode) {
        return [true, ""]
    }

    const requiredPvg = await getPvg({
        rpcHandler,
        userOp,
        entryPoint,
        validate: true
    })

    if (requiredPvg > userOp.preVerificationGas) {
        return [
            false,
            `preVerificationGas is not enough, required: ${requiredPvg}, got: ${userOp.preVerificationGas}`
        ]
    }

    return [true, ""]
}

// Caps preVerificationGas at --max-pre-verification-gas-multiplier of what
// eth_estimateUserOperationGas returns. preVerificationGas is charged in full
// whatever the userOp uses, so an inflated value drains the paymaster
// sponsoring it. Enforced on every apiVersion, as the sender picks it.
const validateMaxPvg = async ({
    rpcHandler,
    userOp,
    entryPoint,
    isBoosted = false
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    isBoosted?: boolean
}): Promise<[boolean, string]> => {
    const {
        maxPreVerificationGasMultiplier,
        emergencyMode,
        v6PreVerificationGasLimitMultiplier,
        v7PreVerificationGasLimitMultiplier
    } = rpcHandler.config

    // Boosted userOps pay no gas. Emergency mode skips it for the same
    // reason as validatePvg.
    if (maxPreVerificationGasMultiplier === 0n || isBoosted || emergencyMode) {
        return [true, ""]
    }

    const pvg = await getPvg({
        rpcHandler,
        userOp,
        entryPoint,
        validate: false
    })

    // Same multipliers as eth_estimateUserOperationGas.
    const estimatedPvg = scaleBigIntByPercent(
        pvg,
        isVersion06(userOp)
            ? v6PreVerificationGasLimitMultiplier
            : v7PreVerificationGasLimitMultiplier
    )
    const maxPvg = scaleBigIntByPercent(
        estimatedPvg,
        maxPreVerificationGasMultiplier
    )

    if (userOp.preVerificationGas > maxPvg) {
        return [
            false,
            `preVerificationGas is too high, max: ${maxPvg}, got: ${userOp.preVerificationGas}`
        ]
    }

    return [true, ""]
}

// Checks shared by eth_sendUserOperation and pimlico_sendUserOperationNow.
export const validateSubmission = async ({
    rpcHandler,
    userOp,
    entryPoint,
    apiVersion,
    isBoosted
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    apiVersion: ApiVersion
    isBoosted: boolean
}): Promise<RpcError | undefined> => {
    const [eip7702Auth, gasPrice, pvg, maxPvg] = await Promise.all([
        rpcHandler.validateEip7702Auth({
            userOp,
            validateSignature: true
        }),
        rpcHandler.validateUserOpGasPrice({ userOp, apiVersion, isBoosted }),
        validatePvg({
            apiVersion,
            rpcHandler,
            userOp,
            entryPoint,
            isBoosted,
            config: rpcHandler.config
        }),
        validateMaxPvg({ rpcHandler, userOp, entryPoint, isBoosted })
    ])

    const toError = (
        [isValid, message]: [boolean, string],
        code: ERC7769Errors
    ): RpcError | undefined =>
        isValid ? undefined : new RpcError(message, code)

    return (
        toError(eip7702Auth, ERC7769Errors.InvalidFields) ??
        toError(gasPrice, ERC7769Errors.InvalidFields) ??
        toError(pvg, ERC7769Errors.SimulateValidation) ??
        toError(maxPvg, ERC7769Errors.InvalidFields)
    )
}

const getUserOpValidationResult = async ({
    rpcHandler,
    userOp,
    entryPoint
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
}): Promise<{
    queuedUserOps: UserOperation[]
    validationResult: ValidationResult & {
        storageMap: StorageMap
        referencedContracts?: ReferencedCodeHashes
    }
}> => {
    const queuedUserOps: UserOperation[] =
        await rpcHandler.mempool.getQueuedOutstandingUserOps({
            userOp,
            entryPoint
        })

    // Log queued userOps.
    if (queuedUserOps.length > 0) {
        const queuedHashes = queuedUserOps.map((userOp) =>
            getUserOpHash({
                userOp,
                entryPointAddress: entryPoint,
                chainId: rpcHandler.config.chainId,
                entrypointVersions: rpcHandler.config.entrypointVersions
            })
        )

        rpcHandler.logger.info({ queuedHashes }, "Found queuedUserOps")
    }

    const validationResult = await rpcHandler.validator.validateUserOp({
        userOp,
        queuedUserOps,
        entryPoint
    })

    return {
        queuedUserOps,
        validationResult
    }
}

// Adds the userOp to the mempool, throws if the mempool rejects it
const addToMempoolOrThrow = async ({
    rpcHandler,
    userOpInfo,
    entryPoint
}: {
    rpcHandler: RpcHandler
    userOpInfo: UserOpInfo
    entryPoint: Address
}): Promise<void> => {
    const [isMempoolAddSuccess, mempoolAddError] = await rpcHandler.mempool.add(
        { userOpInfo, entryPoint }
    )

    if (!isMempoolAddSuccess) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpInfo.userOpHash,
            mempoolAddError,
            getAAError(mempoolAddError)
        )
        throw new RpcError(mempoolAddError, ERC7769Errors.InvalidFields)
    }
}

export async function addToMempoolIfValid({
    rpcHandler,
    userOp,
    entryPoint,
    apiVersion,
    isBoosted = false
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
    apiVersion: ApiVersion
    isBoosted?: boolean
}): Promise<{ userOpHash: Hex; result: "added" | "queued" }> {
    rpcHandler.ensureEntryPointIsSupported(entryPoint)

    // Validate userOp fields (sync - fail fast before expensive async checks)
    const [fieldsValid, fieldsError] = rpcHandler.validateUserOpFields({
        userOp,
        entryPoint,
        isBoosted
    })
    if (!fieldsValid) {
        throw new RpcError(fieldsError, ERC7769Errors.InvalidFields)
    }

    const userOpHash = getUserOpHash({
        userOp,
        entryPointAddress: entryPoint,
        chainId: rpcHandler.config.chainId,
        entrypointVersions: rpcHandler.config.entrypointVersions
    })

    const receivedAt = Date.now()
    const userOpInfo: UserOpInfo = {
        userOp,
        userOpHash,
        receivedAt,
        addedToMempool: receivedAt, // deprecated alias, see withReceivedAt
        submissionAttempts: 0
    }

    // Execute multiple async operations in parallel
    const [
        { queuedUserOps, validationResult },
        currentNonceSeq,
        submissionError,
        [isChainRulesValid, chainRulesError]
    ] = await Promise.all([
        getUserOpValidationResult({ rpcHandler, userOp, entryPoint }),
        rpcHandler.getNonceSeq({ userOp, entryPoint }),
        validateSubmission({
            rpcHandler,
            userOp,
            entryPoint,
            apiVersion,
            isBoosted
        }),
        validateChainRules({
            rpcHandler,
            userOp,
            entryPoint,
            config: rpcHandler.config
        })
    ])

    if (submissionError) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpHash,
            submissionError.message
        )
        throw submissionError
    }

    // Nonce validation
    const [, userOpNonceSeq] = getNonceKeyAndSequence(userOp.nonce)
    if (userOpNonceSeq < currentNonceSeq) {
        const reason =
            "UserOperation failed validation with reason: AA25 invalid account nonce"
        rpcHandler.eventManager.emitFailedValidation(userOpHash, reason, "AA25")
        throw new RpcError(reason, ERC7769Errors.SimulateValidation)
    }

    if (userOpNonceSeq > currentNonceSeq + 10n) {
        const reason =
            "UserOperation failed validaiton with reason: AA25 invalid account nonce"
        rpcHandler.eventManager.emitFailedValidation(userOpHash, reason, "AA25")
        throw new RpcError(reason, ERC7769Errors.SimulateValidation)
    }

    if (userOpNonceSeq > currentNonceSeq + BigInt(queuedUserOps.length)) {
        await addToMempoolOrThrow({ rpcHandler, userOpInfo, entryPoint })
        rpcHandler.eventManager.emitQueued(userOpHash)
        return { result: "queued", userOpHash }
    }

    // Chain rules validation
    if (!isChainRulesValid) {
        rpcHandler.eventManager.emitFailedValidation(
            userOpHash,
            chainRulesError
        )
        throw new RpcError(chainRulesError, ERC7769Errors.InvalidFields)
    }

    // userOp validation
    if (rpcHandler.config.dangerousSkipUserOperationValidation) {
        await addToMempoolOrThrow({ rpcHandler, userOpInfo, entryPoint })
        return { result: "added", userOpHash }
    }

    // ERC-7562 scope rule validation
    rpcHandler.reputationManager.checkReputation(
        userOp,
        entryPoint,
        validationResult
    )

    await rpcHandler.mempool.checkEntityMultipleRoleViolation(
        entryPoint,
        userOp
    )

    // Finally, add to mempool
    await addToMempoolOrThrow({ rpcHandler, userOpInfo, entryPoint })

    return { result: "added", userOpHash }
}

export const ethSendUserOperationHandler = createMethodHandler({
    method: "eth_sendUserOperation",
    schema: sendUserOperationSchema,
    handler: async ({ rpcHandler, params, apiVersion }) => {
        const [userOp, entryPoint] = params

        let status: "added" | "queued" | "rejected" = "rejected"
        try {
            const { result, userOpHash } = await addToMempoolIfValid({
                rpcHandler,
                userOp,
                entryPoint,
                apiVersion
            })

            status = result

            rpcHandler.eventManager.emitReceived(userOpHash)

            return userOpHash
        } catch (error) {
            status = "rejected"
            throw error
        } finally {
            rpcHandler.metrics.userOpsReceived
                .labels({
                    status,
                    type: userOp.eip7702Auth ? "7702" : "regular"
                })
                .inc()
        }
    }
})
