import {
    type Executor,
    type ExecutorManager,
    calculateAA95GasFloor,
    getExecutorPrivateKeys,
    getHandleOpsCalldataSize
} from "@alto/executor"
import type { EventManager, GasPriceManager } from "@alto/handlers"
import type {
    InterfaceReputationManager,
    Mempool,
    StatusManager
} from "@alto/mempool"
import {
    type Address,
    type ApiVersion,
    type BundlerRequest,
    ERC7769Errors,
    EntryPointV06Abi,
    EntryPointV07Abi,
    type InterfaceValidator,
    RpcError,
    type UserOperation
} from "@alto/types"
import {
    type Logger,
    type Metrics,
    getNonceKeyAndSequence,
    getViemEntryPointVersion,
    isVersion06,
    isVersion07,
    scaleBigIntByPercent,
    validatePaymasterSignature
} from "@alto/utils"
import { concat, getContract, zeroAddress } from "viem"
import { recoverAuthorizationAddress } from "viem/utils"
import type { AltoConfig } from "../createConfig"
import type { BundleManager } from "../executor/bundleManager"
import { getEip7702AuthAddress } from "../utils/eip7702"
import type { MethodHandler } from "./createMethodHandler"
import { registerHandlers } from "./methods"

export class RpcHandler {
    public readonly config: AltoConfig
    public readonly validator: InterfaceValidator
    public readonly mempool: Mempool
    public readonly executor: Executor
    public readonly statusManager: StatusManager
    public readonly executorManager: ExecutorManager
    public readonly reputationManager: InterfaceReputationManager
    public readonly metrics: Metrics
    public readonly eventManager: EventManager
    public readonly gasPriceManager: GasPriceManager
    public readonly bundleManager: BundleManager
    public readonly logger: Logger

    private readonly methodHandlers: Map<string, MethodHandler>
    private readonly eip7702CodeCache: Map<Address, boolean>

    constructor({
        config,
        validator,
        mempool,
        executor,
        statusManager,
        executorManager,
        reputationManager,
        bundleManager,
        metrics,
        eventManager,
        gasPriceManager
    }: {
        config: AltoConfig
        validator: InterfaceValidator
        mempool: Mempool
        executor: Executor
        statusManager: StatusManager
        executorManager: ExecutorManager
        reputationManager: InterfaceReputationManager
        bundleManager: BundleManager
        metrics: Metrics
        eventManager: EventManager
        gasPriceManager: GasPriceManager
    }) {
        this.config = config
        this.validator = validator
        this.mempool = mempool
        this.executor = executor
        this.statusManager = statusManager
        this.executorManager = executorManager
        this.reputationManager = reputationManager
        this.metrics = metrics
        this.eventManager = eventManager
        this.gasPriceManager = gasPriceManager
        this.bundleManager = bundleManager

        this.logger = config.getLogger(
            { module: "rpc" },
            {
                level: config.rpcLogLevel || config.logLevel
            }
        )

        this.methodHandlers = new Map()
        this.eip7702CodeCache = new Map()

        registerHandlers(this)
    }

    registerHandler(handler: MethodHandler) {
        this.methodHandlers.set(handler.method, handler)
    }

    async handleMethod(request: BundlerRequest, apiVersion: ApiVersion) {
        const handler = this.methodHandlers.get(request.method)
        if (!handler) {
            throw new RpcError(
                "Method not supported",
                ERC7769Errors.InvalidFields
            )
        }

        return await handler.handler({
            rpcHandler: this,
            params: request.params,
            apiVersion
        })
    }

    ensureEntryPointIsSupported(entryPoint: Address) {
        if (!this.config.entrypoints.includes(entryPoint)) {
            throw new RpcError(
                `EntryPoint ${entryPoint} not supported, supported EntryPoints: ${this.config.entrypoints.join(
                    ", "
                )}`,
                ERC7769Errors.InvalidFields
            )
        }
    }

    ensureDebugEndpointsAreEnabled(methodName: string) {
        if (!this.config.enableDebugEndpoints) {
            throw new RpcError(
                `${methodName} is only available in development environment`
            )
        }
    }

    validateUserOpFields({
        userOp,
        entryPoint,
        isBoosted = false,
        isEstimation = false
    }: {
        userOp: UserOperation
        entryPoint: Address
        isBoosted?: boolean
        isEstimation?: boolean
    }): [boolean, string] {
        // Check for 0x7702 factory without eip7702Auth
        if (
            !userOp.eip7702Auth &&
            isVersion07(userOp) &&
            (userOp.factory === "0x7702" ||
                userOp.factory === "0x7702000000000000000000000000000000000000")
        ) {
            return [
                false,
                "Invalid EIP-7702 userOperation: factory is 0x7702 but eip7702Auth is not provided."
            ]
        }

        // Skip gas/field checks during estimation
        if (isEstimation) {
            return [true, ""]
        }

        const version = getViemEntryPointVersion(userOp, entryPoint)
        if (!getExecutorPrivateKeys({ config: this.config, version })?.length) {
            return [
                false,
                `No executors configured for EntryPoint ${version} userOperations`
            ]
        }

        // Validate paymaster signature for EntryPoint 0.9
        const paymasterSignatureError = validatePaymasterSignature({
            userOp,
            entryPoint
        })
        if (paymasterSignatureError) {
            return [false, paymasterSignatureError]
        }

        if (
            this.config.legacyTransactions &&
            userOp.maxFeePerGas !== userOp.maxPriorityFeePerGas
        ) {
            return [
                false,
                "maxPriorityFeePerGas must equal maxFeePerGas on chains that don't support EIP-1559"
            ]
        }

        if (userOp.verificationGasLimit < 10_000n) {
            return [false, "verificationGasLimit must be at least 10000"]
        }

        if (!isBoosted && userOp.preVerificationGas === 0n) {
            return [
                false,
                "userOperation preVerification gas must be larger than 0"
            ]
        }

        if (userOp.verificationGasLimit === 0n) {
            return [
                false,
                "userOperation verification gas limit must be larger than 0"
            ]
        }

        const gasFloor = calculateAA95GasFloor({
            userOps: [userOp],
            beneficiary: this.config.utilityWalletAddress
        })

        // The executor scales the bundle's tx.gasLimit by executorGasMultiplier,
        // compare against the scaled value to reject userOps that would
        // produce a transaction that can't fit in a block.
        const txGasLimit = scaleBigIntByPercent(
            gasFloor,
            this.config.executorGasMultiplier
        )

        if (txGasLimit > this.config.maxGasPerUserOp) {
            return [
                false,
                `User operation gas limits exceed the max gas per userOp: ${txGasLimit} > ${this.config.maxGasPerUserOp}`
            ]
        }

        // Nodes reject transactions above a size limit, a userOp that
        // doesn't fit in a bundle on its own can never be included.
        const calldataSize = getHandleOpsCalldataSize([userOp])
        if (calldataSize > this.config.maxBundleCalldataSize) {
            return [
                false,
                `userOperation is too large to be bundled: handleOps calldata of ${calldataSize} bytes exceeds the max of ${this.config.maxBundleCalldataSize} bytes`
            ]
        }

        return [true, ""]
    }

    async validateUserOpGasPrice({
        userOp,
        apiVersion,
        isBoosted = false
    }: {
        userOp: UserOperation
        apiVersion: ApiVersion
        isBoosted?: boolean
    }): Promise<[boolean, string]> {
        // Skipped in emergency mode: the gas price bounds are derived from
        // RPC reads that may be stale or replaced by the emergency fallback.
        if (this.config.emergencyMode || isBoosted) {
            return [true, ""]
        }

        // Enforced on every apiVersion: the sender picks the apiVersion, and
        // an inflated gas price drains the paymaster sponsoring the userOp.
        const [isBelowMax, maxError] = await this.validateMaxUserOpGasPrice({
            userOp
        })
        if (!isBelowMax) {
            return [false, maxError]
        }

        if (apiVersion === "v1" || this.config.safeMode) {
            return [true, ""]
        }

        const { lowestMaxFeePerGas, lowestMaxPriorityFeePerGas } =
            await this.gasPriceManager.getLowestValidGasPrices()

        const maxFeePerGas = userOp.maxFeePerGas
        const maxPriorityFeePerGas = userOp.maxPriorityFeePerGas

        if (maxFeePerGas < lowestMaxFeePerGas) {
            return [
                false,
                `maxFeePerGas must be at least ${lowestMaxFeePerGas} (current maxFeePerGas: ${maxFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
            ]
        }

        if (maxPriorityFeePerGas < lowestMaxPriorityFeePerGas) {
            return [
                false,
                `maxPriorityFeePerGas must be at least ${lowestMaxPriorityFeePerGas} (current maxPriorityFeePerGas: ${maxPriorityFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
            ]
        }

        return [true, ""]
    }

    private async validateMaxUserOpGasPrice({
        userOp
    }: {
        userOp: UserOperation
    }): Promise<[boolean, string]> {
        const { maxGasPriceMultiplier, isGasFreeChain } = this.config
        if (maxGasPriceMultiplier === 0n || isGasFreeChain) {
            return [true, ""]
        }

        const { highestMaxFeePerGas, highestMaxPriorityFeePerGas } =
            await this.gasPriceManager.getHighestValidGasPrices()

        const maxAllowedMaxFeePerGas = scaleBigIntByPercent(
            highestMaxFeePerGas,
            maxGasPriceMultiplier
        )
        const maxAllowedMaxPriorityFeePerGas = scaleBigIntByPercent(
            highestMaxPriorityFeePerGas,
            maxGasPriceMultiplier
        )

        if (userOp.maxFeePerGas > maxAllowedMaxFeePerGas) {
            return [
                false,
                `maxFeePerGas must be at most ${maxAllowedMaxFeePerGas} (current maxFeePerGas: ${userOp.maxFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
            ]
        }

        if (userOp.maxPriorityFeePerGas > maxAllowedMaxPriorityFeePerGas) {
            return [
                false,
                `maxPriorityFeePerGas must be at most ${maxAllowedMaxPriorityFeePerGas} (current maxPriorityFeePerGas: ${userOp.maxPriorityFeePerGas}) - use pimlico_getUserOperationGasPrice to get the current gas price`
            ]
        }

        return [true, ""]
    }

    async validateEip7702Auth({
        userOp,
        validateSignature,
        allowNonceMismatchIfDelegated = false
    }: {
        userOp: UserOperation
        validateSignature: boolean
        allowNonceMismatchIfDelegated?: boolean
    }): Promise<[boolean, string]> {
        if (!userOp.eip7702Auth) {
            return [true, ""]
        }

        if (!this.config.codeOverrideSupport || !this.config.eip7702Support) {
            return [
                false,
                "EIP-7702 user operations are not supported on this chain"
            ]
        }

        // Check that auth is valid.
        const delegationDesignator = getEip7702AuthAddress(userOp.eip7702Auth)

        // Validate ECDSA signature components during submission only
        // (during estimation, users send stub authorizations with dummy r/s)
        if (validateSignature) {
            const SECP256K1_N =
                0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
            const r = BigInt(userOp.eip7702Auth.r)
            const s = BigInt(userOp.eip7702Auth.s)

            if (r < 1n || r >= SECP256K1_N || s < 1n || s >= SECP256K1_N) {
                return [
                    false,
                    "Invalid EIP-7702 authorization: Invalid ECDSA signature (r and s must be in [1, secp256k1.n))"
                ]
            }

            // Enforce EIP-2 low-S: signatures with s > secp256k1n/2 are invalid.
            // https://github.com/ethereum/EIPs/blob/bbc3f958/EIPS/eip-7702.md#L111
            if (s > SECP256K1_N / 2n) {
                return [
                    false,
                    "Invalid EIP-7702 authorization: Invalid ECDSA signature (s must be <= secp256k1.n/2)"
                ]
            }
        }

        // Fetch onchain data in parallel
        const [sender, nonceOnChain, delegateCode] = await Promise.all([
            validateSignature
                ? recoverAuthorizationAddress({
                      authorization: {
                          address: delegationDesignator,
                          chainId: userOp.eip7702Auth.chainId,
                          nonce: userOp.eip7702Auth.nonce,
                          r: userOp.eip7702Auth.r,
                          s: userOp.eip7702Auth.s,
                          v: userOp.eip7702Auth.v,
                          yParity: userOp.eip7702Auth.yParity
                      }
                  })
                : userOp.sender,
            this.config.publicClient.getTransactionCount({
                address: userOp.sender
            }),
            this.eip7702CodeCache.has(delegationDesignator)
                ? "has-code"
                : this.config.publicClient.getCode({
                      address: delegationDesignator
                  })
        ])

        if (
            userOp.eip7702Auth.chainId !== this.config.chainId &&
            userOp.eip7702Auth.chainId !== 0
        ) {
            return [
                false,
                "Invalid EIP-7702 authorization: The chainId does not match the userOperation sender address"
            ]
        }

        if (![0, 1].includes(userOp.eip7702Auth.yParity)) {
            return [
                false,
                "Invalid EIP-7702 authorization: The yParity value must be either 0 or 1"
            ]
        }

        // An authorization with the wrong nonce is skipped, it doesn't revert the
        // transaction. If the sender is already delegated to the same address the
        // userOperation still works, so don't reject it. This happens when a new
        // account sends several userOperations with the same authorization.
        // https://github.com/ethereum/EIPs/blob/bbc3f958/EIPS/eip-7702.md#L126-L127
        if (
            nonceOnChain !== userOp.eip7702Auth.nonce &&
            !(
                allowNonceMismatchIfDelegated &&
                (await this.isDelegatedTo({
                    account: userOp.sender,
                    delegate: delegationDesignator
                }))
            )
        ) {
            return [
                false,
                "Invalid EIP-7702 authorization: The nonce does not match the userOperation sender address"
            ]
        }

        if (sender !== userOp.sender) {
            return [
                false,
                "Invalid EIP-7702 authorization: The recovered signer address does not match the userOperation sender address"
            ]
        }

        if (isVersion06(userOp) && userOp.initCode !== "0x") {
            return [
                false,
                "Invalid EIP-7702 authorization: UserOperation cannot contain initCode."
            ]
        }

        if (
            isVersion07(userOp) &&
            userOp.factory !== "0x7702" &&
            userOp.factory !== "0x7702000000000000000000000000000000000000" &&
            userOp.factory !== null
        ) {
            return [
                false,
                "Invalid EIP-7702 authorization: factory must be null or 0x7702."
            ]
        }

        // Check delegation designator
        if (delegationDesignator === zeroAddress) {
            return [
                false,
                "Invalid EIP-7702 authorization: Cannot delegate to the zero address."
            ]
        }

        // Use the delegateCode we already got from Promise.all
        const hasCode = this.eip7702CodeCache.has(delegationDesignator)

        if (!hasCode) {
            if (delegateCode === undefined || delegateCode === "0x") {
                return [
                    false,
                    `Invalid EIP-7702 authorization: Delegate ${delegationDesignator} has no code.`
                ]
            }

            this.eip7702CodeCache.set(delegationDesignator, true)
        }

        return [true, ""]
    }

    private async isDelegatedTo({
        account,
        delegate
    }: { account: Address; delegate: Address }): Promise<boolean> {
        const code = await this.config.publicClient.getCode({
            address: account
        })
        return (
            code?.toLowerCase() === concat(["0xef0100", delegate]).toLowerCase()
        )
    }

    async getNonceSeq({
        userOp,
        entryPoint
    }: { userOp: UserOperation; entryPoint: Address }) {
        const entryPointContract = getContract({
            address: entryPoint,
            abi: isVersion06(userOp) ? EntryPointV06Abi : EntryPointV07Abi,
            client: {
                public: this.config.publicClient
            }
        })

        const [nonceKey] = getNonceKeyAndSequence(userOp.nonce)

        const getNonceResult = await entryPointContract.read.getNonce(
            [userOp.sender, nonceKey],
            {
                blockTag: "latest"
            }
        )

        const [_, currentNonceSeq] = getNonceKeyAndSequence(getNonceResult)

        return currentNonceSeq
    }
}
