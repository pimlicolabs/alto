import {
    http,
    type Address,
    CallExecutionError,
    ExecutionRevertedError,
    type Hex,
    RpcRequestError,
    createPublicClient,
    encodeAbiParameters,
    encodeFunctionData,
    parseAbi,
    zeroAddress,
    zeroHash
} from "viem"
import {
    entryPoint06Address,
    entryPoint07Address,
    entryPoint08Address,
    entryPoint09Address
} from "viem/account-abstraction"
import { foundry } from "viem/chains"
import { describe, expect, inject, test, vi } from "vitest"
import {
    detectEntryPointVersion,
    detectEntryPointVersions
} from "../../../src/utils/entryPointVersion.js"

const PROBE_ABI = parseAbi([
    "function getDomainSeparatorV4() view returns (bytes32)",
    "function getCurrentUserOpHash() view returns (bytes32)",
    "function supportsInterface(bytes4 interfaceId) view returns (bool)",
    "function getNonce(address sender, uint192 key) view returns (uint256)"
])

const GET_DOMAIN_SEPARATOR_DATA = encodeFunctionData({
    abi: PROBE_ABI,
    functionName: "getDomainSeparatorV4"
})
const GET_CURRENT_USER_OP_HASH_DATA = encodeFunctionData({
    abi: PROBE_ABI,
    functionName: "getCurrentUserOpHash"
})
const SUPPORTS_ERC165_DATA = encodeFunctionData({
    abi: PROBE_ABI,
    functionName: "supportsInterface",
    args: ["0x01ffc9a7"]
})
const GET_NONCE_DATA = encodeFunctionData({
    abi: PROBE_ABI,
    functionName: "getNonce",
    args: [zeroAddress, 1n]
})

const DOMAIN_SEPARATOR: Hex =
    "0x1111111111111111111111111111111111111111111111111111111111111111"
const BOOL_TRUE_BYTES: Hex = encodeAbiParameters([{ type: "bool" }], [true])
const NONCE_KEY_1_BYTES: Hex = encodeAbiParameters(
    [{ type: "uint256" }],
    [1n << 64n]
)

// Non-canonical EntryPoint v0.8 deployment (no 0x433708 prefix, e.g. zkSync)
const NON_CANONICAL_V08: Address = "0x261eacB7541bB50cE6dc76c88bff7291B7b235AD"
const NON_CANONICAL_V09: Address = "0x9999999999999999999999999999999999999999"
const NON_CANONICAL_V07: Address = "0x7777777777777777777777777777777777777777"
const NON_CANONICAL_V06: Address = "0x6666666666666666666666666666666666666666"

type MockLogger = Parameters<typeof detectEntryPointVersions>[0]["logger"]

function revertError() {
    return new CallExecutionError(new ExecutionRevertedError({}), {})
}

function transportError() {
    return new CallExecutionError(
        new RpcRequestError({
            body: {},
            error: { code: -32000, message: "header not found" },
            url: "http://localhost:8545"
        }),
        {}
    )
}

function createMockClient(
    responder: (params: { to?: Address; data?: Hex }) => {
        data?: Hex
    }
) {
    return {
        call: (params: { to?: Address; data?: Hex }) =>
            Promise.resolve().then(() => responder(params))
    } as unknown as Parameters<
        typeof detectEntryPointVersion
    >[0]["publicClient"]
}

describe("detectEntryPointVersion", () => {
    test("detects all four deployed EntryPoint versions on chain", async () => {
        const anvilRpc = inject("anvilRpc")
        const publicClient = createPublicClient({
            chain: foundry,
            transport: http(anvilRpc)
        })

        const versions = await detectEntryPointVersions({
            publicClient,
            entrypoints: [
                entryPoint06Address,
                entryPoint07Address,
                entryPoint08Address,
                entryPoint09Address
            ]
        })

        expect(versions.get(entryPoint06Address.toLowerCase())).toBe("0.6")
        expect(versions.get(entryPoint07Address.toLowerCase())).toBe("0.7")
        expect(versions.get(entryPoint08Address.toLowerCase())).toBe("0.8")
        expect(versions.get(entryPoint09Address.toLowerCase())).toBe("0.9")
    })

    test("detects v0.9 on a non-canonical address", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === GET_DOMAIN_SEPARATOR_DATA) {
                return { data: DOMAIN_SEPARATOR }
            }
            if (data === GET_CURRENT_USER_OP_HASH_DATA) {
                return { data: zeroHash }
            }
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V09
        })
        expect(version).toBe("0.9")
    })

    test("detects v0.8 on a non-canonical address", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === GET_DOMAIN_SEPARATOR_DATA) {
                return { data: DOMAIN_SEPARATOR }
            }
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V08
        })
        expect(version).toBe("0.8")
    })

    test("detects v0.7 on a non-canonical address", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === GET_NONCE_DATA) {
                return { data: NONCE_KEY_1_BYTES }
            }
            if (data === SUPPORTS_ERC165_DATA) {
                return { data: BOOL_TRUE_BYTES }
            }
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V07
        })
        expect(version).toBe("0.7")
    })

    test("detects v0.6 on a non-canonical address", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === GET_NONCE_DATA) {
                return { data: NONCE_KEY_1_BYTES }
            }
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V06
        })
        expect(version).toBe("0.6")
    })

    test("returns undefined for non-EntryPoint ERC-165 contracts", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === SUPPORTS_ERC165_DATA) {
                return { data: BOOL_TRUE_BYTES }
            }
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V07
        })
        expect(version).toBeUndefined()
    })

    test("returns undefined for contracts that revert on all probes", async () => {
        const publicClient = createMockClient(() => {
            throw revertError()
        })

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V08
        })
        expect(version).toBeUndefined()
    })

    test("returns undefined for a zero-returning fallback contract", async () => {
        const publicClient = createMockClient(() => ({
            data: zeroHash
        }))

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V08
        })
        expect(version).toBeUndefined()
    })

    test("returns undefined for empty 0x fallback responses", async () => {
        const publicClient = createMockClient(() => ({
            data: "0x"
        }))

        const version = await detectEntryPointVersion({
            publicClient,
            entryPoint: NON_CANONICAL_V08
        })
        expect(version).toBeUndefined()
    })

    test("rethrows non-revert RPC errors instead of downgrading version", async () => {
        const publicClient = createMockClient(({ data }) => {
            if (data === GET_DOMAIN_SEPARATOR_DATA) {
                return { data: DOMAIN_SEPARATOR }
            }
            if (data === GET_CURRENT_USER_OP_HASH_DATA) {
                throw transportError()
            }
            throw revertError()
        })

        await expect(
            detectEntryPointVersion({
                publicClient,
                entryPoint: entryPoint09Address
            })
        ).rejects.toThrow("header not found")
    })
})

describe("detectEntryPointVersions", () => {
    test("normalizes addresses, warns on prefix mismatch, and omits addresses on transport errors", async () => {
        const mismatchedPrefix: Address =
            "0x4337080000000000000000000000000000000001"
        const unknownContract: Address =
            "0x1111111111111111111111111111111111111111"

        const responses = new Map<string, Hex>([
            [
                `${NON_CANONICAL_V08}:${GET_DOMAIN_SEPARATOR_DATA}`,
                DOMAIN_SEPARATOR
            ],
            [
                `${mismatchedPrefix}:${GET_DOMAIN_SEPARATOR_DATA}`,
                DOMAIN_SEPARATOR
            ],
            [`${mismatchedPrefix}:${GET_CURRENT_USER_OP_HASH_DATA}`, zeroHash]
        ])

        const publicClient = createMockClient(({ to, data }) => {
            if (to === entryPoint08Address) {
                throw transportError()
            }
            const response = responses.get(`${to}:${data}`)
            if (response !== undefined) {
                return { data: response }
            }
            throw revertError()
        })

        const info = vi.fn()
        const warn = vi.fn()
        const logger = { info, warn } as unknown as MockLogger

        const versions = await detectEntryPointVersions({
            publicClient,
            entrypoints: [
                NON_CANONICAL_V08,
                mismatchedPrefix,
                unknownContract,
                entryPoint08Address
            ],
            logger
        })

        expect(versions.get(NON_CANONICAL_V08.toLowerCase())).toBe("0.8")
        expect(versions.get(mismatchedPrefix.toLowerCase())).toBe("0.9")
        expect(versions.has(unknownContract.toLowerCase())).toBe(false)
        // Transport error must omit entryPoint08Address so canonical prefix fallback stays intact
        expect(versions.has(entryPoint08Address.toLowerCase())).toBe(false)
        expect(info).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledTimes(3)
    })
})
