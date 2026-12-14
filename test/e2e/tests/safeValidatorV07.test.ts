import { runInNewContext } from "node:vm"
import {
    type Address,
    type Hex,
    concat,
    encodeErrorResult,
    encodeFunctionResult,
    getAddress,
    hexToBytes,
    parseAbi,
    toFunctionSelector,
    toHex,
    zeroAddress
} from "viem"
import { describe, expect, test, vi } from "vitest"
import {
    type ExitInfo,
    bundlerCollectorTracer
} from "../../../src/rpc/validation/BundlerCollectorTracerV07.ts"
import { SafeValidator } from "../../../src/rpc/validation/SafeValidator.ts"
import {
    type LogDb,
    type LogStep,
    getTracerBodyString
} from "../../../src/rpc/validation/tracer.ts"
import {
    ERC7769Errors,
    EntryPointV07Abi,
    type UserOperation07,
    pimlicoSimulationsAbi
} from "../../../src/types/index.ts"

// Unit tests of the safe mode validation of EntryPoint v0.7+ userOps. They
// replay tracer results, so they don't use the anvil and alto instances.

type Tracer = ReturnType<typeof bundlerCollectorTracer>

const ENTRY_POINTS: { version: string; entryPoint: Address }[] = [
    {
        version: "0.7",
        entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032"
    },
    {
        version: "0.8",
        entryPoint: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108"
    },
    {
        version: "0.9",
        entryPoint: "0x433709009b8330fda32311df1c2afa402ed8d009"
    }
]

const DELEGATE_AND_REVERT_SELECTOR = toFunctionSelector(
    "function delegateAndRevert(address,bytes)"
)

const MAX_UINT48 = 2 ** 48 - 1

// Optional chaining and nullish coalescing, the tracer is run by the node
const ES2020_SYNTAX = /\?\?|\?\.(?!\d)/

const userOp: UserOperation07 = {
    sender: "0x1111111111111111111111111111111111111111",
    nonce: 0n,
    callData: "0x",
    signature: "0x",
    factory: null,
    factoryData: null,
    paymaster: null,
    paymasterData: null,
    paymasterVerificationGasLimit: null,
    paymasterPostOpGasLimit: null,
    callGasLimit: 100000n,
    verificationGasLimit: 100000n,
    preVerificationGas: 50000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n
}

const stakeInfo = { stake: 2n, unstakeDelaySec: 3n }

type ValidationResultOverrides = {
    accountValidationData?: bigint
    paymasterValidationData?: bigint
    paymasterContext?: Hex
    aggregator?: Address
}

// Return data of EntryPointSimulations.simulateValidation
const validationResult = ({
    accountValidationData = 0n,
    paymasterValidationData = 0n,
    paymasterContext = "0x",
    aggregator = zeroAddress
}: ValidationResultOverrides = {}): Hex =>
    encodeFunctionResult({
        abi: pimlicoSimulationsAbi,
        functionName: "simulateValidation",
        result: {
            returnInfo: {
                preOpGas: 42n,
                prefund: 10n,
                accountValidationData,
                paymasterValidationData,
                paymasterContext
            },
            senderInfo: stakeInfo,
            factoryInfo: stakeInfo,
            paymasterInfo: stakeInfo,
            aggregatorInfo: { aggregator, stakeInfo }
        }
    })

// Revert data of EntryPoint.delegateAndRevert
const delegateAndRevert = (success: boolean, ret: Hex): Hex =>
    encodeErrorResult({
        abi: EntryPointV07Abi,
        errorName: "DelegateAndRevert",
        args: [success, ret]
    })

const validationSuccess = (overrides: ValidationResultOverrides = {}): Hex =>
    delegateAndRevert(true, validationResult(overrides))

const failedOp = (reason: string): Hex =>
    encodeErrorResult({
        abi: EntryPointV07Abi,
        errorName: "FailedOp",
        args: [0n, reason]
    })

const failedOpWithRevert = (reason: string, inner: Hex): Hex =>
    encodeErrorResult({
        abi: EntryPointV07Abi,
        errorName: "FailedOpWithRevert",
        args: [0n, reason, inner]
    })

const solidityError = (message: string): Hex =>
    encodeErrorResult({
        abi: parseAbi(["error Error(string message)"]),
        errorName: "Error",
        args: [message]
    })

// Evaluates the tracer the way it is sent to the node, in a context that only
// has the helpers of a geth JS tracer. It starts inside of the account's
// validateUserOp, optionally with the revert of delegateAndRevert recorded.
const createTracer = (delegateAndRevertData?: Hex): Tracer => {
    const tracer: Tracer = runInNewContext(
        `(${getTracerBodyString(bundlerCollectorTracer)})`,
        {
            toAddress: (hex: string) =>
                hexToBytes(`0x${hex.padStart(40, "0")}`),
            toHex: (value: Uint8Array | string) =>
                typeof value === "string" ? value.toLowerCase() : toHex(value)
        }
    )

    tracer.currentLevel = {
        topLevelMethodSig: "0x19822f7c", // validateUserOp
        topLevelTargetAddress: userOp.sender,
        access: {},
        opcodes: {},
        extCodeAccessInfo: {},
        contractSize: {}
    }
    tracer.callsFromEntryPoint.push(tracer.currentLevel)

    if (delegateAndRevertData) {
        tracer.calls.push({
            type: "REVERT",
            gasUsed: 0,
            data: delegateAndRevertData
        })
    }

    return tracer
}

// The account makes a STATICCALL to an address that has no code
const staticCallEmptyAddress = (tracer: Tracer, address: bigint) => {
    tracer.step?.(
        {
            getDepth: () => 4,
            getGas: () => 10000,
            getCost: () => 100,
            op: { toString: () => "STATICCALL" },
            stack: {
                length: () => 6,
                peek: (index: number) => (index === 1 ? address : 0n)
            }
        } as unknown as LogStep,
        { getCode: () => new Uint8Array(0) } as unknown as LogDb
    )
}

// Validates the userOp with debug_traceCall returning the given result
const validate = (
    traceResult: unknown,
    entryPoint: Address = ENTRY_POINTS[0].entryPoint
) => {
    const logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
    }

    const validator = new SafeValidator({
        config: {
            publicClient: { request: () => Promise.resolve(traceResult) },
            getLogger: () => logger,
            pimlicoSimulationContract: zeroAddress,
            entrypointSimulationContractV7: zeroAddress,
            entrypointSimulationContractV8: zeroAddress,
            entrypointSimulationContractV9: zeroAddress
        }
    } as unknown as ConstructorParameters<typeof SafeValidator>[0])

    return validator.getValidationResult07({
        userOp,
        queuedUserOps: [],
        entryPoint,
        codeHashes: { addresses: [], hash: "0x" }
    })
}

const rejection = (
    validation: Promise<unknown>
): Promise<{ code?: number; message: string }> =>
    validation.then(
        () => {
            throw new Error("Expected the validation to be rejected")
        },
        (error) => error
    )

describe("SafeValidator EntryPoint v0.7+ validation", () => {
    describe("successful simulateValidation", () => {
        test.each(ENTRY_POINTS)(
            "decodes the result for EntryPoint $version",
            async ({ entryPoint }) => {
                const result = await validate(
                    createTracer(validationSuccess()),
                    entryPoint
                )

                expect(result.senderInfo).toEqual({
                    ...stakeInfo,
                    addr: userOp.sender
                })
                expect(result.factoryInfo).toBeUndefined()
                expect(result.paymasterInfo).toBeUndefined()
                expect(result.returnInfo.preOpGas).toBe(42n)
                expect(result.returnInfo.prefund).toBe(10n)
                expect(result.returnInfo.paymasterContext).toBe("0x")
                expect(result.returnInfo.accountSigFailed).toBe(false)
                expect(result.returnInfo.paymasterSigFailed).toBe(false)
                expect(result.returnInfo.validAfter).toBe(0)
                expect(result.returnInfo.validUntil).toBe(MAX_UINT48)
                expect(result.storageMap).toEqual({})
            }
        )

        test.each([1, 31, 32, 33, 64, 100, 2048])(
            "accepts a paymasterContext of %i bytes",
            async (size) => {
                const paymasterContext: Hex = `0x${"ab".repeat(size)}`

                const result = await validate(
                    createTracer(validationSuccess({ paymasterContext }))
                )

                expect(result.returnInfo.paymasterContext).toBe(
                    paymasterContext
                )
            }
        )

        test("accepts a result with an aggregator", async () => {
            const aggregator = "0x00000000000000000000000000000000deadbeef"

            const result = await validate(
                createTracer(
                    validationSuccess({
                        aggregator,
                        paymasterContext: "0x1234"
                    })
                )
            )

            expect(result.aggregatorInfo).toEqual({
                aggregator: getAddress(aggregator),
                stakeInfo
            })
            expect(result.returnInfo.paymasterContext).toBe("0x1234")
        })
    })

    describe("rejected validation data", () => {
        test.each([
            {
                name: "a failed account signature",
                overrides: { accountValidationData: 1n },
                code: ERC7769Errors.InvalidSignature,
                message: "Invalid UserOp signature"
            },
            {
                name: "a failed paymaster signature",
                overrides: { paymasterValidationData: 1n },
                code: ERC7769Errors.InvalidSignature,
                message: "Invalid UserOp paymasterData"
            },
            {
                name: "an expired validUntil",
                overrides: { accountValidationData: 1n << 160n },
                code: ERC7769Errors.ExpiresShortly,
                message: "UserOperation expires too soon"
            },
            {
                name: "a future validAfter",
                overrides: {
                    paymasterValidationData: BigInt(MAX_UINT48) << 208n
                },
                code: ERC7769Errors.ExpiresShortly,
                message: "User operation is not valid yet"
            }
        ])("rejects $name", async ({ overrides, code, message }) => {
            const error = await rejection(
                validate(createTracer(validationSuccess(overrides)))
            )

            expect(error).toBeInstanceOf(Error)
            expect(error.code).toBe(code)
            expect(error.message).toContain(message)
        })
    })

    describe("failed simulateValidation", () => {
        test.each([
            {
                name: "AA24 to an invalid signature",
                revert: failedOp("AA24 signature error"),
                code: ERC7769Errors.InvalidSignature,
                message: "AA24 signature error"
            },
            {
                name: "AA34 to an invalid signature",
                revert: failedOp("AA34 signature error"),
                code: ERC7769Errors.InvalidSignature,
                message: "AA34 signature error"
            },
            {
                name: "AA31 to a low paymaster deposit",
                revert: failedOp("AA31 paymaster deposit too low"),
                code: ERC7769Errors.PaymasterDepositTooLow,
                message: "AA31 paymaster deposit too low"
            },
            {
                name: "AA32 to an expiring userOp",
                revert: failedOp("AA32 paymaster expired or not due"),
                code: ERC7769Errors.ExpiresShortly,
                message: "AA32 paymaster expired or not due"
            },
            {
                name: "AA20 to a failed validation",
                revert: failedOp("AA20 account not deployed"),
                code: ERC7769Errors.SimulateValidation,
                message: "AA20 account not deployed"
            },
            {
                name: "AA30 to a failed paymaster validation",
                revert: failedOp("AA30 paymaster not deployed"),
                code: ERC7769Errors.SimulatePaymasterValidation,
                message: "AA30 paymaster not deployed"
            },
            {
                name: "AA23 with the revert string of the account",
                revert: failedOpWithRevert(
                    "AA23 reverted",
                    solidityError("invalid owner")
                ),
                code: ERC7769Errors.SimulateValidation,
                message: "AA23 reverted invalid owner"
            },
            {
                name: "AA23 with the panic of the account",
                revert: failedOpWithRevert(
                    "AA23 reverted",
                    encodeErrorResult({
                        abi: parseAbi(["error Panic(uint256 code)"]),
                        errorName: "Panic",
                        args: [17n]
                    })
                ),
                code: ERC7769Errors.SimulateValidation,
                message: "AA23 reverted arithmetic overflow/underflow"
            },
            {
                name: "AA23 with an empty revert of the account",
                revert: failedOpWithRevert("AA23 reverted", "0x"),
                code: ERC7769Errors.SimulateValidation,
                message: "AA23 reverted 0x"
            },
            {
                name: "AA23 without trusting the revert string for the code",
                revert: failedOpWithRevert(
                    "AA23 reverted",
                    solidityError("AA24 signature error")
                ),
                code: ERC7769Errors.SimulateValidation,
                message: "AA23 reverted AA24 signature error"
            },
            {
                name: "AA33 with the custom error of the paymaster",
                revert: failedOpWithRevert("AA33 reverted", "0xdeadbeef"),
                code: ERC7769Errors.SimulatePaymasterValidation,
                message: "AA33 reverted 0xdeadbeef"
            },
            {
                name: "a require string of the EntryPoint",
                revert: solidityError("AA93 invalid paymasterAndData"),
                code: ERC7769Errors.SimulateValidation,
                message: "AA93 invalid paymasterAndData"
            },
            {
                name: "another EntryPoint error to its name",
                revert: encodeErrorResult({
                    abi: EntryPointV07Abi,
                    errorName: "SignatureValidationFailed",
                    args: [zeroAddress]
                }),
                code: ERC7769Errors.SimulateValidation,
                message: "SignatureValidationFailed"
            },
            {
                name: "an unknown error with its revert data",
                revert: "0xdeadbeef" as Hex,
                code: ERC7769Errors.SimulateValidation,
                message:
                    "simulateValidation reverted with unknown error: 0xdeadbeef"
            },
            {
                name: "an empty revert",
                revert: "0x" as Hex,
                code: ERC7769Errors.SimulateValidation,
                message: "simulateValidation reverted without revert data"
            }
        ])("maps $name", async ({ revert, code, message }) => {
            const error = await rejection(
                validate(createTracer(delegateAndRevert(false, revert)))
            )

            expect(error).toBeInstanceOf(Error)
            expect(error.code).toBe(code)
            expect(error.message).toBe(message)
        })
    })

    describe("malformed trace results", () => {
        test.each([
            { name: "an empty revert", data: "0x" as Hex },
            { name: "an unknown selector", data: "0xdeadbeef" as Hex },
            {
                name: "a truncated DelegateAndRevert",
                data: delegateAndRevert(true, "0x").slice(0, 10) as Hex
            },
            {
                name: "a FailedOp outside of DelegateAndRevert",
                data: failedOp("AA24 signature error")
            },
            { name: "an empty result", data: delegateAndRevert(true, "0x") },
            {
                name: "a result that is too short",
                data: delegateAndRevert(true, "0x1234")
            },
            {
                name: "a result with overlapping tuple offsets",
                data: delegateAndRevert(true, `0x${"00".repeat(544)}`)
            },
            {
                name: "a result followed by extra bytes",
                data: delegateAndRevert(
                    true,
                    concat([validationResult(), `0x${"00".repeat(32)}`])
                )
            }
        ])("rejects $name", async ({ data }) => {
            const error = await rejection(validate(createTracer(data)))

            expect(error).toBeInstanceOf(Error)
            expect(error.code).toBe(ERC7769Errors.SimulateValidation)
        })

        test("rejects a trace that doesn't end in a revert", async () => {
            const tracer = createTracer()

            const withoutCalls = await rejection(validate(tracer))
            expect(withoutCalls.code).toBe(ERC7769Errors.SimulateValidation)

            tracer.calls.push({
                type: "RETURN",
                gasUsed: 0,
                data: validationSuccess()
            })
            const lastReturns = await rejection(validate(tracer))
            expect(lastReturns.code).toBe(ERC7769Errors.SimulateValidation)
        })

        test("rejects a missing trace result", async () => {
            const error = await rejection(validate(undefined))

            expect(error.code).toBe(ERC7769Errors.SimulateValidation)
        })
    })

    describe("tracer", () => {
        test("has no optional chaining or nullish coalescing", () => {
            expect(getTracerBodyString(bundlerCollectorTracer)).not.toMatch(
                ES2020_SYNTAX
            )
        })

        test("keeps the whole DelegateAndRevert payload", async () => {
            const tracer = createTracer()
            const paymasterContext: Hex = `0x${"ab".repeat(2048)}`
            const ret = validationResult({ paymasterContext })
            const revertData = delegateAndRevert(true, ret)

            const entryPoint = ENTRY_POINTS[0].entryPoint
            const entryPointSimulations =
                "0x2222222222222222222222222222222222222222"
            const frame = {
                getGas: () => 100000,
                getValue: () => 0n
            }

            // PimlicoSimulations -> EntryPoint.delegateAndRevert
            tracer.enter?.({
                ...frame,
                getType: () => "CALL",
                getFrom: () => zeroAddress,
                getTo: () => entryPoint,
                getInput: () => DELEGATE_AND_REVERT_SELECTOR
            })
            // EntryPoint -> EntryPointSimulations.simulateValidation
            tracer.enter?.({
                ...frame,
                getType: () => "DELEGATECALL",
                getFrom: () => entryPoint,
                getTo: () => entryPointSimulations,
                getInput: () => "0x12345678"
            })
            tracer.exit?.({
                getError: () => null,
                getGasUsed: () => 1000,
                getOutput: () => Buffer.from(hexToBytes(ret))
            })
            tracer.exit?.({
                getError: () => "execution reverted",
                getGasUsed: () => 1000,
                getOutput: () => Buffer.from(hexToBytes(revertData))
            })

            const [nested, outer] = tracer.calls.slice(-2) as ExitInfo[]
            // Only the frame called by PimlicoSimulations isn't truncated
            expect(nested.type).toBe("RETURN")
            expect(nested.data).toBe(ret.slice(0, 4000))
            expect(outer.type).toBe("REVERT")
            expect(outer.data).toBe(revertData)

            const result = await validate(tracer)
            expect(result.returnInfo.paymasterContext).toBe(paymasterContext)
        })

        test("[OP-062] allows core precompiles and P256VERIFY", async () => {
            const precompiles = [
                ...Array.from({ length: 0x11 }, (_, i) => BigInt(i + 1)),
                0x100n
            ]

            for (const address of precompiles) {
                const tracer = createTracer(validationSuccess())
                staticCallEmptyAddress(tracer, address)

                expect(
                    Object.keys(tracer.currentLevel.contractSize)
                ).toHaveLength(0)
                await expect(validate(tracer)).resolves.toBeDefined()
            }
        })

        test("[OP-041] rejects other addresses without code", async () => {
            const addresses = [
                0n,
                0x12n,
                0x1fn,
                0x99n,
                0xffn,
                0x101n,
                0x110n,
                0x111n,
                0x1000n,
                2n ** 53n + 1n,
                2n ** 159n + 0x100n,
                BigInt("0x0100000000000000000000000000000000000001")
            ]

            for (const address of addresses) {
                const tracer = createTracer(validationSuccess())
                staticCallEmptyAddress(tracer, address)

                const hex = toHex(address, { size: 20 })
                expect(tracer.currentLevel.contractSize[hex].contractSize).toBe(
                    0
                )

                const error = await rejection(validate(tracer))
                expect(error.code).toBe(ERC7769Errors.OpcodeValidation)
                expect(error.message).toContain(hex)
            }
        })
    })
})
