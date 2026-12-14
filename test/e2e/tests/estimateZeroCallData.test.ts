import type { Address, Hex } from "viem"
import {
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { describe, expect, test, vi } from "vitest"
import type { AltoConfig } from "../../../src/createConfig.ts"
import type { GasPriceManager } from "../../../src/handlers/gasPriceManager.ts"
import { GasEstimator07 } from "../../../src/rpc/estimation/gasEstimations07.ts"
import type { SimulateHandleOpResult } from "../../../src/rpc/estimation/types.ts"
import { ethEstimateUserOperationGasHandler } from "../../../src/rpc/methods/eth_estimateUserOperationGas.ts"
import type { RpcHandler } from "../../../src/rpc/rpcHandler.ts"
import type {
    UserOperation,
    UserOperation06,
    UserOperation07
} from "../../../src/types/schemas.ts"

// These tests run against mocked simulations, they cover how the estimation
// treats callGasLimit for userOperations with empty callData.

// preVerificationGas does not depend on the simulated callGasLimit.
vi.mock("../../../src/rpc/estimation/preVerificationGas/index.ts", () => ({
    getBasePvgComponent: () => 50_000n,
    getDynamicPvgComponent: () => Promise.resolve(0n),
    getFullGasLimitPvg: () => Promise.resolve(0n),
    getL2PvgComponent: () => Promise.resolve(0n)
}))

// GasEstimator07's dependencies are replaced as its simulation calls are
// mocked, only the orchestration of these calls is tested.
vi.mock("@alto/utils", () => ({
    getEntryPointSimulationsAddress: () => undefined,
    getViemEntryPointVersion: () => "0.7",
    toPackedUserOp: (userOp: unknown) => userOp
}))

vi.mock("../../../src/executor/senderManager/index.ts", () => ({
    getEthCallSender: () => undefined
}))

vi.mock("../../../src/executor/utils.ts", () => ({
    packUserOps: (userOps: unknown[]) => userOps
}))

vi.mock("../../../src/rpc/estimation/utils.ts", () => ({
    decodeSimulateHandleOpError: () => {
        throw new Error("Unexpected simulation error")
    },
    prepareSimulationOverrides07: () => Promise.resolve(undefined),
    prepareStateOverride: () => undefined,
    simulationErrors: []
}))

const SENDER: Address = "0x1111111111111111111111111111111111111111"

const SIMULATION_CALL_GAS_LIMIT = 10_000_000n
const CALL_GAS_LIMIT_FLOOR = 500_000n

// Values returned by the mocked simulations.
const SIMULATED_CALL_GAS = 30_000n
const SIMULATED_VERIFICATION_GAS = 60_000n
const SIMULATED_PAYMASTER_VERIFICATION_GAS = 40_000n
const SIMULATED_PRE_OP_GAS = 50_000n
const SIMULATED_PAID = 100_000n

const AA33_ERROR =
    "UserOperation reverted during simulation with reason: AA33 reverted CallGasLimitNonZero"

const EXECUTION_RESULT_06 = {
    preOpGas: SIMULATED_PRE_OP_GAS,
    paid: SIMULATED_PAID,
    validAfter: 0,
    validUntil: 0,
    targetSuccess: false,
    targetResult: "0x" as Hex
}

const EXECUTION_RESULT_07 = {
    preOpGas: SIMULATED_PRE_OP_GAS,
    paid: SIMULATED_PAID,
    accountValidationData: 0n,
    paymasterValidationData: 0n,
    paymasterVerificationGasLimit: 0n,
    paymasterPostOpGasLimit: 0n,
    targetSuccess: false,
    targetResult: "0x" as Hex
}

const createUserOp = ({
    entryPointVersion,
    callData,
    nonce = 1n
}: {
    entryPointVersion: string
    callData: Hex
    nonce?: bigint
}): UserOperation => {
    const sharedFields = {
        sender: SENDER,
        nonce,
        callData,
        // Gas limits sent by the user are not used by the estimation.
        callGasLimit: 123_456n,
        verificationGasLimit: 123_456n,
        preVerificationGas: 123_456n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        signature: "0x" as Hex
    }

    if (entryPointVersion === "0.6") {
        const userOp: UserOperation06 = {
            ...sharedFields,
            initCode: "0x",
            paymasterAndData: "0x"
        }

        return userOp
    }

    const userOp: UserOperation07 = {
        ...sharedFields,
        factory: null,
        factoryData: null,
        paymaster: null,
        paymasterVerificationGasLimit: null,
        paymasterPostOpGasLimit: null,
        paymasterData: null
    }

    return userOp
}

type ValidatorArgs = {
    userOp: UserOperation
    entryPoint: Address
    queuedUserOps: UserOperation[]
}

// Mocks the validator used by the RPC handler. When strict it behaves like an
// account or paymaster that reverts if callGasLimit is not zero.
const createValidator = ({ strict = false }: { strict?: boolean } = {}) => {
    const getExecutionResult = vi.fn(
        ({ userOp }: ValidatorArgs): Promise<SimulateHandleOpResult> => {
            if (strict && userOp.callGasLimit !== 0n) {
                return Promise.resolve({
                    result: "failed",
                    data: AA33_ERROR,
                    code: -32501
                })
            }

            if ("initCode" in userOp) {
                return Promise.resolve({
                    result: "execution",
                    data: {
                        executionResult: EXECUTION_RESULT_06
                    }
                })
            }

            return Promise.resolve({
                result: "execution",
                data: {
                    callGasLimit: SIMULATED_CALL_GAS,
                    verificationGasLimit: SIMULATED_VERIFICATION_GAS,
                    paymasterVerificationGasLimit: 0n,
                    executionResult: EXECUTION_RESULT_07
                }
            })
        }
    )

    const validateHandleOp = vi.fn(({ userOp }: ValidatorArgs) => {
        if (strict && userOp.callGasLimit !== 0n) {
            return Promise.reject(new Error(AA33_ERROR))
        }

        return Promise.resolve({
            callGasLimit: userOp.callGasLimit,
            verificationGasLimit: userOp.verificationGasLimit,
            paymasterVerificationGasLimit:
                "paymasterVerificationGasLimit" in userOp
                    ? userOp.paymasterVerificationGasLimit
                    : null,
            paymasterPostOpGasLimit:
                "paymasterPostOpGasLimit" in userOp
                    ? userOp.paymasterPostOpGasLimit
                    : null
        })
    })

    return { getExecutionResult, validateHandleOp }
}

const createRpcHandler = ({
    validator,
    queuedUserOps = []
}: {
    validator: ReturnType<typeof createValidator>
    queuedUserOps?: UserOperation[]
}): RpcHandler => {
    const rpcHandler = {
        config: {
            chainId: 31_337,
            chargesFullGasLimit: false,
            simulationCallGasLimit: SIMULATION_CALL_GAS_LIMIT,
            simulationVerificationGasLimit: 10_000_000n,
            simulationPaymasterVerificationGasLimit: 5_000_000n,
            simulationPaymasterPostOpGasLimit: 2_000_000n,
            v6CallGasLimitMultiplier: 100n,
            v6VerificationGasLimitMultiplier: 100n,
            v6PreVerificationGasLimitMultiplier: 100n,
            v7CallGasLimitMultiplier: 100n,
            v7VerificationGasLimitMultiplier: 100n,
            v7PaymasterVerificationGasLimitMultiplier: 100n,
            v7PaymasterPostOpGasLimitMultiplier: 100n,
            v7PreVerificationGasLimitMultiplier: 100n,
            callGasLimitFloor: CALL_GAS_LIMIT_FLOOR
        },
        logger: { info: vi.fn() },
        mempool: {
            getQueuedOutstandingUserOps: () => Promise.resolve(queuedUserOps)
        },
        gasPriceManager: {},
        validator,
        ensureEntryPointIsSupported: vi.fn(),
        validateUserOpFields: () => [true, ""],
        validateEip7702Auth: () => Promise.resolve([true, ""])
    }

    return rpcHandler as unknown as RpcHandler
}

const estimateUserOperationGas = ({
    rpcHandler,
    userOp,
    entryPoint
}: {
    rpcHandler: RpcHandler
    userOp: UserOperation
    entryPoint: Address
}) => {
    return ethEstimateUserOperationGasHandler.handler({
        rpcHandler,
        apiVersion: "v2",
        params: [userOp, entryPoint]
    })
}

describe.each([
    {
        entryPoint: entryPoint06Address,
        entryPointVersion: "0.6",
        // v0.6 has no binary search, callGasLimit is derived from the
        // execution result: paid / maxFeePerGas - preOpGas + 71_000.
        expectedCallGasLimit: 121_000n
    },
    {
        entryPoint: entryPoint07Address,
        entryPointVersion: "0.7",
        expectedCallGasLimit: SIMULATED_CALL_GAS
    },
    {
        entryPoint: entryPoint08Address,
        entryPointVersion: "0.8",
        expectedCallGasLimit: SIMULATED_CALL_GAS
    },
    {
        entryPoint: entryPoint09Address,
        entryPointVersion: "0.9",
        expectedCallGasLimit: SIMULATED_CALL_GAS
    }
])(
    "$entryPointVersion eth_estimateUserOperationGas callGasLimit",
    ({ entryPoint, entryPointVersion, expectedCallGasLimit }) => {
        const emptyCallDataUserOp = createUserOp({
            entryPointVersion,
            callData: "0x"
        })
        const callDataUserOp = createUserOp({
            entryPointVersion,
            callData: "0x1234"
        })
        const queuedUserOps = [
            createUserOp({ entryPointVersion, callData: "0x1234", nonce: 0n })
        ]

        test("Empty callData is simulated and validated with zero callGasLimit", async () => {
            const validator = createValidator()
            const rpcHandler = createRpcHandler({ validator })

            const estimation = await estimateUserOperationGas({
                rpcHandler,
                userOp: emptyCallDataUserOp,
                entryPoint
            })

            expect(validator.getExecutionResult).toHaveBeenCalledTimes(1)
            expect(validator.getExecutionResult).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callData: "0x",
                        callGasLimit: 0n
                    }),
                    queuedUserOps: []
                })
            )
            expect(validator.validateHandleOp).toHaveBeenCalledTimes(1)
            expect(validator.validateHandleOp).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callData: "0x",
                        callGasLimit: 0n
                    })
                })
            )
            expect(estimation.callGasLimit).toBe(0n)
        })

        test("Empty callData can be estimated when a non-zero callGasLimit is rejected", async () => {
            const validator = createValidator({ strict: true })
            const rpcHandler = createRpcHandler({ validator })

            const estimation = await estimateUserOperationGas({
                rpcHandler,
                userOp: emptyCallDataUserOp,
                entryPoint
            })

            expect(estimation.callGasLimit).toBe(0n)

            // The same validator rejects userOperations that have callData.
            await expect(
                estimateUserOperationGas({
                    rpcHandler,
                    userOp: callDataUserOp,
                    entryPoint
                })
            ).rejects.toThrow("AA33")
        })

        test("Empty callData keeps zero callGasLimit when userOps are queued", async () => {
            const validator = createValidator({ strict: true })
            const rpcHandler = createRpcHandler({ validator, queuedUserOps })

            const estimation = await estimateUserOperationGas({
                rpcHandler,
                userOp: emptyCallDataUserOp,
                entryPoint
            })

            expect(validator.getExecutionResult).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({ callGasLimit: 0n }),
                    queuedUserOps
                })
            )
            expect(validator.validateHandleOp).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({ callGasLimit: 0n }),
                    queuedUserOps
                })
            )
            expect(estimation.callGasLimit).toBe(0n)
        })

        test("Non-empty callData is simulated with simulationCallGasLimit", async () => {
            const validator = createValidator()
            const rpcHandler = createRpcHandler({ validator })

            const estimation = await estimateUserOperationGas({
                rpcHandler,
                userOp: callDataUserOp,
                entryPoint
            })

            expect(validator.getExecutionResult).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callData: "0x1234",
                        callGasLimit: SIMULATION_CALL_GAS_LIMIT
                    })
                })
            )
            expect(validator.validateHandleOp).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callData: "0x1234",
                        callGasLimit: expectedCallGasLimit
                    })
                })
            )
            expect(estimation.callGasLimit).toBe(expectedCallGasLimit)
        })

        test("Non-empty callData is raised to callGasLimitFloor when userOps are queued", async () => {
            const validator = createValidator()
            const rpcHandler = createRpcHandler({ validator, queuedUserOps })

            const estimation = await estimateUserOperationGas({
                rpcHandler,
                userOp: callDataUserOp,
                entryPoint
            })

            expect(validator.getExecutionResult).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callGasLimit: SIMULATION_CALL_GAS_LIMIT
                    }),
                    queuedUserOps
                })
            )
            expect(validator.validateHandleOp).toHaveBeenCalledWith(
                expect.objectContaining({
                    userOp: expect.objectContaining({
                        callGasLimit: CALL_GAS_LIMIT_FLOOR
                    })
                })
            )
            expect(estimation.callGasLimit).toBe(CALL_GAS_LIMIT_FLOOR)
        })
    }
)

type BinarySearchMethod =
    | "binarySearchVerificationGas"
    | "binarySearchPaymasterVerificationGas"
    | "binarySearchCallGas"

// GasEstimator07's private methods that send the simulation calls.
type GasEstimatorInternals = {
    getSimulationParams: () => unknown
    performBinarySearch: (args: {
        methodName: BinarySearchMethod
    }) => Promise<unknown>
    simulateHandleOp: () => Promise<unknown>
    simulateAndEstimateGasLimits: () => Promise<unknown>
}

const BINARY_SEARCH_GAS: Record<BinarySearchMethod, bigint> = {
    binarySearchVerificationGas: SIMULATED_VERIFICATION_GAS,
    binarySearchPaymasterVerificationGas: SIMULATED_PAYMASTER_VERIFICATION_GAS,
    binarySearchCallGas: SIMULATED_CALL_GAS
}

const createGasEstimator = (splitSimulationCalls: boolean) => {
    const config = {
        splitSimulationCalls,
        logLevel: "info",
        getLogger: () => ({ warn: vi.fn() })
    }

    const gasEstimator = new GasEstimator07(
        config as unknown as AltoConfig,
        {} as unknown as GasPriceManager
    )
    const internals = gasEstimator as unknown as GasEstimatorInternals

    vi.spyOn(internals, "getSimulationParams").mockReturnValue({})

    const performBinarySearch = vi
        .spyOn(internals, "performBinarySearch")
        .mockImplementation(({ methodName }) => {
            return Promise.resolve({
                result: "success",
                data: {
                    gasUsed: BINARY_SEARCH_GAS[methodName],
                    success: true,
                    returnData: "0x"
                }
            })
        })

    const simulateHandleOp = vi
        .spyOn(internals, "simulateHandleOp")
        .mockResolvedValue({
            result: "execution",
            data: {
                executionResult: EXECUTION_RESULT_07
            }
        })

    const simulateAndEstimateGasLimits = vi
        .spyOn(internals, "simulateAndEstimateGasLimits")
        .mockResolvedValue({
            result: "success",
            verificationGas: SIMULATED_VERIFICATION_GAS,
            paymasterVerificationGas: SIMULATED_PAYMASTER_VERIFICATION_GAS,
            executionResult: EXECUTION_RESULT_07
        })

    return {
        gasEstimator,
        performBinarySearch,
        simulateHandleOp,
        simulateAndEstimateGasLimits
    }
}

describe.each([
    {
        splitSimulationCalls: true,
        // The verification gas limits are binary searched individually.
        otherBinarySearches: [
            "binarySearchVerificationGas",
            "binarySearchPaymasterVerificationGas"
        ],
        simulateHandleOpCalls: 1,
        simulateAndEstimateGasLimitsCalls: 0
    },
    {
        splitSimulationCalls: false,
        // The verification gas limits come from simulateAndEstimateGas.
        otherBinarySearches: [],
        simulateHandleOpCalls: 0,
        simulateAndEstimateGasLimitsCalls: 1
    }
])(
    "GasEstimator07.simulateHandleOp07 with splitSimulationCalls=$splitSimulationCalls",
    ({
        splitSimulationCalls,
        otherBinarySearches,
        simulateHandleOpCalls,
        simulateAndEstimateGasLimitsCalls
    }) => {
        test("Empty callData skips binarySearchCallGas", async () => {
            const {
                gasEstimator,
                performBinarySearch,
                simulateHandleOp,
                simulateAndEstimateGasLimits
            } = createGasEstimator(splitSimulationCalls)

            const result = await gasEstimator.simulateHandleOp07({
                entryPoint: entryPoint07Address,
                userOp: createUserOp({
                    entryPointVersion: "0.7",
                    callData: "0x"
                }) as UserOperation07,
                queuedUserOps: []
            })

            const binarySearches = performBinarySearch.mock.calls.map(
                ([{ methodName }]) => methodName
            )

            expect(binarySearches).toEqual(otherBinarySearches)
            expect(simulateHandleOp).toHaveBeenCalledTimes(
                simulateHandleOpCalls
            )
            expect(simulateAndEstimateGasLimits).toHaveBeenCalledTimes(
                simulateAndEstimateGasLimitsCalls
            )
            expect(result).toEqual({
                result: "execution",
                data: {
                    callGasLimit: 0n,
                    verificationGasLimit: SIMULATED_VERIFICATION_GAS,
                    paymasterVerificationGasLimit:
                        SIMULATED_PAYMASTER_VERIFICATION_GAS,
                    executionResult: EXECUTION_RESULT_07
                }
            })
        })

        test("Non-empty callData runs binarySearchCallGas", async () => {
            const {
                gasEstimator,
                performBinarySearch,
                simulateHandleOp,
                simulateAndEstimateGasLimits
            } = createGasEstimator(splitSimulationCalls)

            const result = await gasEstimator.simulateHandleOp07({
                entryPoint: entryPoint07Address,
                userOp: createUserOp({
                    entryPointVersion: "0.7",
                    callData: "0x1234"
                }) as UserOperation07,
                queuedUserOps: []
            })

            const binarySearches = performBinarySearch.mock.calls.map(
                ([{ methodName }]) => methodName
            )

            expect(binarySearches).toEqual([
                ...otherBinarySearches,
                "binarySearchCallGas"
            ])
            expect(simulateHandleOp).toHaveBeenCalledTimes(
                simulateHandleOpCalls
            )
            expect(simulateAndEstimateGasLimits).toHaveBeenCalledTimes(
                simulateAndEstimateGasLimitsCalls
            )
            expect(result).toEqual({
                result: "execution",
                data: {
                    callGasLimit: SIMULATED_CALL_GAS,
                    verificationGasLimit: SIMULATED_VERIFICATION_GAS,
                    paymasterVerificationGasLimit:
                        SIMULATED_PAYMASTER_VERIFICATION_GAS,
                    executionResult: EXECUTION_RESULT_07
                }
            })
        })
    }
)
