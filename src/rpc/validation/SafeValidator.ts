import type { SenderManager } from "@alto/executor"
import type { GasPriceManager } from "@alto/handlers"
import {
    type Address,
    CodeHashGetterAbi,
    CodeHashGetterBytecode,
    ERC7769Errors,
    EntryPointV06Abi,
    EntryPointV07Abi,
    type InterfaceValidator,
    type ReferencedCodeHashes,
    RpcError,
    type StakeInfo,
    type StorageMap,
    type UserOperation,
    type UserOperation06,
    type UserOperation07,
    type ValidationResult,
    type ValidationResult06,
    type ValidationResult07,
    pimlicoSimulationsAbi
} from "@alto/types"
import type { Metrics } from "@alto/utils"
import {
    getAddressFromInitCodeOrPaymasterAndData,
    getAuthorizationStateOverrides,
    getEntryPointSimulationsAddress,
    getViemEntryPointVersion,
    jsonStringifyWithBigint,
    toPackedUserOp
} from "@alto/utils"
import {
    type ExecutionRevertedError,
    type Hex,
    decodeErrorResult,
    decodeFunctionResult,
    encodeDeployData,
    encodeFunctionData,
    encodeFunctionResult,
    zeroAddress
} from "viem"
import type { AltoConfig } from "../../createConfig"
import { parseFailedOpWithRevert, toErc7769Code } from "../estimation/utils"
import {
    type BundlerTracerResult,
    type ExitInfo,
    bundlerCollectorTracer
} from "./BundlerCollectorTracerV07"
import { tracerResultParserV06 } from "./TracerResultParserV06"
import { tracerResultParserV07 } from "./TracerResultParserV07"
import { UnsafeValidator } from "./UnsafeValidator"
import { debug_traceCall } from "./tracer"

// EntryPoint errors, plus the plain require strings (e.g. "AA93 invalid
// paymasterAndData") that the EntryPoint doesn't wrap in a FailedOp.
const validationRevertAbi = [
    ...EntryPointV07Abi,
    {
        inputs: [{ name: "message", type: "string" }],
        name: "Error",
        type: "error"
    }
] as const

// Maps the revert data of a failed simulateValidation to an RpcError, keeping
// the same revert details that the unsafe validator reports.
function toValidationErrorV07(data: Hex): RpcError {
    if (data === "0x") {
        return new RpcError(
            "simulateValidation reverted without revert data",
            ERC7769Errors.SimulateValidation
        )
    }

    try {
        const inner = decodeErrorResult({ abi: validationRevertAbi, data })

        if (inner.errorName === "FailedOp") {
            const reason = inner.args[1]
            return new RpcError(reason, toErc7769Code(reason))
        }

        if (inner.errorName === "FailedOpWithRevert") {
            const reason = inner.args[1]
            // The error code only depends on the EntryPoint's reason, the
            // inner revert data is controlled by the account or paymaster.
            return new RpcError(
                `${reason} ${parseFailedOpWithRevert(inner.args[2])}`,
                toErc7769Code(reason)
            )
        }

        if (inner.errorName === "Error") {
            const reason = inner.args[0]
            return new RpcError(reason, toErc7769Code(reason))
        }

        return new RpcError(inner.errorName, ERC7769Errors.SimulateValidation)
    } catch {
        return new RpcError(
            `simulateValidation reverted with unknown error: ${data}`,
            ERC7769Errors.SimulateValidation
        )
    }
}

function decodeValidationResultV07(data: Hex) {
    try {
        const outer = decodeErrorResult({ abi: EntryPointV07Abi, data })
        if (outer.errorName !== "DelegateAndRevert") {
            throw new RpcError(
                "Expected DelegateAndRevert from EntryPoint",
                ERC7769Errors.SimulateValidation
            )
        }

        const [success, result] = outer.args
        if (success) {
            const simulation = {
                abi: pimlicoSimulationsAbi,
                functionName: "simulateValidation"
            } as const
            const decoded = decodeFunctionResult({
                ...simulation,
                data: result
            })
            // Overlapping tuple offsets can decode as an all-zero success.
            if (
                encodeFunctionResult({ ...simulation, result: decoded }) !==
                result.toLowerCase()
            ) {
                throw new RpcError(
                    "Invalid simulateValidation return data",
                    ERC7769Errors.SimulateValidation
                )
            }
            return decoded
        }

        throw toValidationErrorV07(result)
    } catch (error) {
        if (error instanceof RpcError) {
            throw error
        }
        throw new RpcError(
            "Could not decode simulateValidation result",
            ERC7769Errors.SimulateValidation
        )
    }
}

export class SafeValidator
    extends UnsafeValidator
    implements InterfaceValidator
{
    private readonly senderManager: SenderManager

    constructor({
        config,
        senderManager,
        metrics,
        gasPriceManager
    }: {
        config: AltoConfig
        senderManager: SenderManager
        metrics: Metrics
        gasPriceManager: GasPriceManager
    }) {
        super({
            config,
            metrics,
            gasPriceManager
        })
        this.senderManager = senderManager
    }

    async validateUserOp(args: {
        userOp: UserOperation
        queuedUserOps: UserOperation[]
        entryPoint: Address
        referencedContracts?: ReferencedCodeHashes
    }): Promise<
        ValidationResult & {
            storageMap: StorageMap
            referencedContracts?: ReferencedCodeHashes
        }
    > {
        const { userOp, queuedUserOps, entryPoint, referencedContracts } = args
        try {
            const validationResult = await this.getValidationResult({
                userOp,
                queuedUserOps,
                entryPoint,
                codeHashes: referencedContracts
            })

            this.metrics.userOpsValidationSuccess.inc()

            return validationResult
        } catch (e) {
            this.metrics.userOpsValidationFailure.inc()
            throw e
        }
    }

    async getCodeHashes(addresses: string[]): Promise<ReferencedCodeHashes> {
        const deployData = encodeDeployData({
            abi: CodeHashGetterAbi,
            bytecode: CodeHashGetterBytecode,
            args: [addresses]
        })

        // Only the sender of an eth_call, so the wallet isn't taken from
        // its pool.
        const [wallet] = this.senderManager.getAllWallets()

        let hash = ""

        try {
            await this.config.publicClient.call({
                account: wallet,
                data: deployData
            })
        } catch (e) {
            const error = e as ExecutionRevertedError
            // biome-ignore lint/suspicious/noExplicitAny: it's a generic type
            hash = (error.walk() as any).data
        }

        return {
            hash,
            addresses
        }
    }

    async getValidationResult07(args: {
        userOp: UserOperation07
        queuedUserOps: UserOperation[]
        entryPoint: Address
        codeHashes?: ReferencedCodeHashes
    }): Promise<
        ValidationResult07 & {
            storageMap: StorageMap
            referencedContracts?: ReferencedCodeHashes
        }
    > {
        const { userOp, queuedUserOps, entryPoint, codeHashes } = args
        if (codeHashes && codeHashes.addresses.length > 0) {
            const { hash } = await this.getCodeHashes(codeHashes.addresses)
            if (hash !== codeHashes.hash) {
                throw new RpcError(
                    "code hashes mismatch",
                    ERC7769Errors.OpcodeValidation
                )
            }
        }

        const [res, tracerResult] = await this.getValidationResultWithTracerV07(
            userOp,
            queuedUserOps as UserOperation07[],
            entryPoint
        )

        const [contractAddresses, storageMap] = tracerResultParserV07(
            userOp,
            tracerResult,
            res,
            entryPoint.toLowerCase() as Address
        )

        const referencedContracts: ReferencedCodeHashes =
            codeHashes || (await this.getCodeHashes(contractAddresses))

        return {
            ...res,
            referencedContracts,
            storageMap
        }
    }

    async getValidationResult06(args: {
        userOp: UserOperation06
        entryPoint: Address
        codeHashes?: ReferencedCodeHashes
    }): Promise<
        ValidationResult06 & {
            referencedContracts?: ReferencedCodeHashes
            storageMap: StorageMap
        }
    > {
        const { userOp, entryPoint, codeHashes } = args
        if (codeHashes && codeHashes.addresses.length > 0) {
            const { hash } = await this.getCodeHashes(codeHashes.addresses)
            if (hash !== codeHashes.hash) {
                throw new RpcError(
                    "code hashes mismatch",
                    ERC7769Errors.OpcodeValidation
                )
            }
        }

        const [res, tracerResult] = await this.getValidationResultWithTracerV06(
            userOp,
            entryPoint
        )

        const [contractAddresses, storageMap] = tracerResultParserV06(
            userOp,
            tracerResult,
            res,
            entryPoint.toLowerCase() as Address
        )

        const referencedContracts: ReferencedCodeHashes =
            codeHashes || (await this.getCodeHashes(contractAddresses))

        // biome-ignore lint/suspicious/noExplicitAny: it's a generic type
        if ((res as any) === "0x") {
            throw new Error(
                "simulateValidation reverted with no revert string!"
            )
        }
        const validationResult = {
            ...res,
            referencedContracts,
            storageMap
        }

        if (validationResult.returnInfo.sigFailed) {
            throw new RpcError(
                "Invalid UserOp signature or paymaster signature",
                ERC7769Errors.InvalidSignature
            )
        }

        const now = Date.now() / 1000

        this.logger.debug({
            validAfter: validationResult.returnInfo.validAfter,
            validUntil: validationResult.returnInfo.validUntil,
            now: now
        })

        if (validationResult.returnInfo.validAfter > now - 5) {
            throw new RpcError(
                "User operation is not valid yet",
                ERC7769Errors.ExpiresShortly
            )
        }

        if (validationResult.returnInfo.validUntil < now + 30) {
            throw new RpcError("expires too soon", ERC7769Errors.ExpiresShortly)
        }

        return validationResult
    }

    async getValidationResultWithTracerV06(
        userOp: UserOperation06,
        entryPoint: Address
    ): Promise<[ValidationResult06, BundlerTracerResult]> {
        const stateOverrides = getAuthorizationStateOverrides({
            userOps: [userOp]
        })

        const tracerResult = await debug_traceCall(
            this.config.publicClient,
            {
                from: zeroAddress,
                to: entryPoint,
                gas: this.config.fixedGasLimitForEstimation,
                data: encodeFunctionData({
                    abi: EntryPointV06Abi,
                    functionName: "simulateValidation",
                    args: [userOp]
                })
            },
            {
                tracer: bundlerCollectorTracer,
                stateOverrides
            }
        )

        const lastResult = tracerResult.calls.slice(-1)[0]
        if (lastResult.type !== "REVERT") {
            throw new Error("Invalid response. simulateCall must revert")
        }

        const data = (lastResult as ExitInfo).data
        if (data === "0x") {
            // biome-ignore lint/suspicious/noExplicitAny: it's a generic type
            return [data as any, tracerResult]
        }

        try {
            const { errorName, args: errorArgs } = decodeErrorResult({
                abi: EntryPointV06Abi,
                data
            })

            const errFullName = `${errorName}(${errorArgs.toString()})`
            const errorResult = this.parseErrorResultV06(userOp, {
                errorName,
                errorArgs
            })
            if (!errorName.includes("Result")) {
                // a real error, not a result.
                throw new Error(errFullName)
            }
            // @ts-ignore
            return [errorResult, tracerResult]
            // biome-ignore lint/suspicious/noExplicitAny: it's a generic type
        } catch (e: any) {
            // if already parsed, throw as is
            if (e.code != null) {
                throw e
            }
            throw new RpcError(data)
        }
    }

    parseErrorResultV06(
        userOp: UserOperation06,
        // biome-ignore lint/suspicious/noExplicitAny: it's a generic type
        errorResult: { errorName: string; errorArgs: any }
    ): ValidationResult {
        if (!errorResult?.errorName?.startsWith("ValidationResult")) {
            // parse it as FailedOp
            // if its FailedOp, then we have the paymaster param... otherwise its an Error(string)
            let paymaster = errorResult.errorArgs.paymaster
            if (paymaster === zeroAddress) {
                paymaster = undefined
            }

            const msg: string =
                errorResult.errorArgs[1] ?? errorResult.toString()

            if (paymaster == null) {
                throw new RpcError(
                    `account validation failed: ${msg}`,
                    ERC7769Errors.SimulateValidation
                )
            }
            throw new RpcError(
                `paymaster validation failed: ${msg}`,
                ERC7769Errors.SimulatePaymasterValidation,
                {
                    paymaster
                }
            )
        }

        const [
            returnInfo,
            senderInfo,
            factoryInfo,
            paymasterInfo,
            aggregatorInfo // may be missing (exists only SimulationResultWithAggregator)
        ] = errorResult.errorArgs

        // extract address from "data" (first 20 bytes)
        // add it as "addr" member to the "stakeinfo" struct
        // if no address, then return "undefined" instead of struct.
        function fillEntity(data: Hex, info: StakeInfo): StakeInfo | undefined {
            const addr = getAddressFromInitCodeOrPaymasterAndData(data)
            return addr == null
                ? undefined
                : {
                      ...info,
                      addr
                  }
        }

        function fillEntityAggregator(
            data: Hex,
            info: StakeInfo
        ): { aggregator: Address; stakeInfo: StakeInfo } | undefined {
            const addr = getAddressFromInitCodeOrPaymasterAndData(data)
            return addr == null
                ? undefined
                : {
                      aggregator: data,
                      stakeInfo: {
                          ...info,
                          addr
                      }
                  }
        }

        return {
            returnInfo,
            senderInfo: {
                ...senderInfo,
                addr: userOp.sender
            },
            factoryInfo: fillEntity(userOp.initCode, factoryInfo),
            paymasterInfo: fillEntity(userOp.paymasterAndData, paymasterInfo),
            aggregatorInfo: fillEntityAggregator(
                aggregatorInfo?.actualAggregator,
                aggregatorInfo?.stakeInfo
            )
        }
    }

    async getValidationResultWithTracerV07(
        userOp: UserOperation07,
        queuedUserOps: UserOperation07[],
        entryPoint: Address
    ): Promise<[ValidationResult07, BundlerTracerResult]> {
        const packedUserOp = toPackedUserOp(userOp)
        const packedQueuedUserOps = queuedUserOps.map((uop) =>
            toPackedUserOp(uop)
        )

        const entryPointSimulationsAddress = getEntryPointSimulationsAddress({
            version: getViemEntryPointVersion(userOp, entryPoint),
            config: this.config
        })
        const pimlicoSimulationsAddress = this.config.pimlicoSimulationContract

        if (!entryPointSimulationsAddress || !pimlicoSimulationsAddress) {
            throw new Error(
                "Entrypoint simulations contract not found for this version"
            )
        }

        const entryPointSimulationsCallData = encodeFunctionData({
            abi: pimlicoSimulationsAbi,
            functionName: "simulateValidation",
            args: [
                entryPointSimulationsAddress,
                entryPoint,
                packedQueuedUserOps,
                packedUserOp
            ]
        })

        const stateOverrides = getAuthorizationStateOverrides({
            userOps: [userOp]
        })

        const tracerResult: BundlerTracerResult = await debug_traceCall(
            this.config.publicClient,
            {
                from: zeroAddress,
                to: pimlicoSimulationsAddress,
                gas: this.config.fixedGasLimitForEstimation,
                data: entryPointSimulationsCallData
            },
            {
                tracer: bundlerCollectorTracer,
                stateOverrides
            }
        )

        this.logger.info(
            `tracerResult: ${jsonStringifyWithBigint(tracerResult)}`
        )

        const lastResult = tracerResult?.calls?.at(-1)
        if (lastResult?.type !== "REVERT" || !("data" in lastResult)) {
            throw new RpcError(
                "Expected simulateValidation trace to end in a revert",
                ERC7769Errors.SimulateValidation
            )
        }

        const validationResult = decodeValidationResultV07(lastResult.data)

        const mergedValidation = this.mergeValidationDataValues(
            validationResult.returnInfo.accountValidationData,
            validationResult.returnInfo.paymasterValidationData
        )

        const res = {
            returnInfo: {
                ...validationResult.returnInfo,
                accountSigFailed: mergedValidation.accountSigFailed,
                paymasterSigFailed: mergedValidation.paymasterSigFailed,
                validUntil: mergedValidation.validUntil,
                validAfter: mergedValidation.validAfter
            },
            senderInfo: {
                ...validationResult.senderInfo,
                addr: userOp.sender
            },
            factoryInfo:
                userOp.factory && validationResult.factoryInfo
                    ? {
                          ...validationResult.factoryInfo,
                          addr: userOp.factory
                      }
                    : undefined,
            paymasterInfo:
                userOp.paymaster && validationResult.paymasterInfo
                    ? {
                          ...validationResult.paymasterInfo,
                          addr: userOp.paymaster
                      }
                    : undefined,
            aggregatorInfo: validationResult.aggregatorInfo,
            storageMap: {}
        }

        // this.validateStorageAccessList(userOp, res, accessList)

        if (res.returnInfo.accountSigFailed) {
            throw new RpcError(
                "Invalid UserOp signature",
                ERC7769Errors.InvalidSignature
            )
        }

        if (res.returnInfo.paymasterSigFailed) {
            throw new RpcError(
                "Invalid UserOp paymasterData",
                ERC7769Errors.InvalidSignature
            )
        }

        const now = Math.floor(Date.now() / 1000)

        if (res.returnInfo.validAfter > now - 5) {
            throw new RpcError(
                `User operation is not valid yet, validAfter=${res.returnInfo.validAfter}, now=${now}`,
                ERC7769Errors.ExpiresShortly
            )
        }

        if (
            res.returnInfo.validUntil == null ||
            res.returnInfo.validUntil < now + 30
        ) {
            throw new RpcError(
                `UserOperation expires too soon, validUntil=${res.returnInfo.validUntil}, now=${now}`,
                ERC7769Errors.ExpiresShortly
            )
        }

        return [res, tracerResult]
    }
}
