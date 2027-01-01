import type { Logger } from "pino"
import {
    type Address,
    BaseError,
    type Chain,
    ContractFunctionRevertedError,
    ExecutionRevertedError,
    type Hex,
    type PublicClient,
    RpcRequestError,
    type Transport,
    decodeFunctionResult,
    encodeFunctionData,
    parseAbi,
    size,
    zeroAddress,
    zeroHash
} from "viem"
import type { EntryPointVersion } from "viem/account-abstraction"

/** Map from lowercase EntryPoint address to its detected ERC-4337 version. */
export type EntryPointVersionMap = ReadonlyMap<string, EntryPointVersion>

const ENTRY_POINT_PROBE_ABI = parseAbi([
    "function getDomainSeparatorV4() view returns (bytes32)",
    "function getCurrentUserOpHash() view returns (bytes32)",
    "function supportsInterface(bytes4 interfaceId) view returns (bool)",
    "function getNonce(address sender, uint192 key) view returns (uint256)"
])

const ERC165_INTERFACE_ID: Hex = "0x01ffc9a7"
const GET_NONCE_KEY = 1n

const GET_DOMAIN_SEPARATOR_DATA = encodeFunctionData({
    abi: ENTRY_POINT_PROBE_ABI,
    functionName: "getDomainSeparatorV4"
})

const GET_CURRENT_USER_OP_HASH_DATA = encodeFunctionData({
    abi: ENTRY_POINT_PROBE_ABI,
    functionName: "getCurrentUserOpHash"
})

const SUPPORTS_ERC165_DATA = encodeFunctionData({
    abi: ENTRY_POINT_PROBE_ABI,
    functionName: "supportsInterface",
    args: [ERC165_INTERFACE_ID]
})

const GET_NONCE_DATA = encodeFunctionData({
    abi: ENTRY_POINT_PROBE_ABI,
    functionName: "getNonce",
    args: [zeroAddress, GET_NONCE_KEY]
})

const REVERT_MESSAGE_PATTERN =
    /execution reverted|vm execution error|reverted|invalid opcode/i

function isExecutionRevertError(err: unknown): boolean {
    if (!(err instanceof BaseError)) {
        return false
    }
    return Boolean(
        err.walk(
            (e) =>
                e instanceof ExecutionRevertedError ||
                e instanceof ContractFunctionRevertedError ||
                (e instanceof RpcRequestError &&
                    (e.code === ExecutionRevertedError.code ||
                        REVERT_MESSAGE_PATTERN.test(e.details ?? "") ||
                        REVERT_MESSAGE_PATTERN.test(e.shortMessage ?? "")))
        )
    )
}

async function probeCall({
    publicClient,
    to,
    data
}: {
    publicClient: Pick<PublicClient<Transport, Chain>, "call">
    to: Address
    data: Hex
}): Promise<Hex | undefined> {
    try {
        const result = await publicClient.call({ to, data })
        return result.data
    } catch (err) {
        if (isExecutionRevertError(err)) {
            return undefined
        }
        throw err
    }
}

function hasValidV06OrV07Nonce(data: Hex | undefined): boolean {
    if (!data || size(data) !== 32) {
        return false
    }
    try {
        const nonce = decodeFunctionResult({
            abi: ENTRY_POINT_PROBE_ABI,
            functionName: "getNonce",
            data
        })
        return nonce >> 64n === GET_NONCE_KEY
    } catch {
        return false
    }
}

function supportsErc165Result(data: Hex | undefined): boolean {
    if (!data || size(data) !== 32) {
        return false
    }
    try {
        return decodeFunctionResult({
            abi: ENTRY_POINT_PROBE_ABI,
            functionName: "supportsInterface",
            data
        })
    } catch {
        return false
    }
}

/**
 * Detect the ERC-4337 EntryPoint version on chain by probing version-specific
 * read-only view functions:
 * - v0.9: exposes both `getDomainSeparatorV4()` and `getCurrentUserOpHash()`
 * - v0.8: exposes `getDomainSeparatorV4()`, reverts on `getCurrentUserOpHash()`
 * - v0.7: exposes `getNonce(address,uint192)` and ERC-165 `supportsInterface(0x01ffc9a7)`, reverts on `getDomainSeparatorV4()`
 * - v0.6: exposes `getNonce(address,uint192)`, reverts on `getDomainSeparatorV4()` and `supportsInterface(0x01ffc9a7)`
 *
 * Non-revert RPC or transport errors are rethrown so callers never misclassify
 * an EntryPoint as an older version due to a transient node failure.
 */
export async function detectEntryPointVersion({
    publicClient,
    entryPoint
}: {
    publicClient: Pick<PublicClient<Transport, Chain>, "call">
    entryPoint: Address
}): Promise<EntryPointVersion | undefined> {
    const domainSeparator = await probeCall({
        publicClient,
        to: entryPoint,
        data: GET_DOMAIN_SEPARATOR_DATA
    })
    if (
        domainSeparator &&
        size(domainSeparator) === 32 &&
        domainSeparator !== zeroHash
    ) {
        const currentUserOpHash = await probeCall({
            publicClient,
            to: entryPoint,
            data: GET_CURRENT_USER_OP_HASH_DATA
        })
        return currentUserOpHash && size(currentUserOpHash) === 32
            ? "0.9"
            : "0.8"
    }

    const nonceData = await probeCall({
        publicClient,
        to: entryPoint,
        data: GET_NONCE_DATA
    })
    if (!hasValidV06OrV07Nonce(nonceData)) {
        return undefined
    }

    const erc165Data = await probeCall({
        publicClient,
        to: entryPoint,
        data: SUPPORTS_ERC165_DATA
    })
    return supportsErc165Result(erc165Data) ? "0.7" : "0.6"
}

function getPrefixVersionHint(
    normalizedAddress: string
): EntryPointVersion | undefined {
    if (normalizedAddress.startsWith("0x433709")) {
        return "0.9"
    }
    if (normalizedAddress.startsWith("0x433708")) {
        return "0.8"
    }
    return undefined
}

export async function detectEntryPointVersions({
    publicClient,
    entrypoints,
    logger
}: {
    publicClient: Pick<PublicClient<Transport, Chain>, "call">
    entrypoints: readonly Address[]
    logger?: Logger
}): Promise<EntryPointVersionMap> {
    const versions = new Map<string, EntryPointVersion>()

    const results = await Promise.all(
        entrypoints.map(async (entryPoint) => {
            try {
                const version = await detectEntryPointVersion({
                    publicClient,
                    entryPoint
                })
                return { entryPoint, version, error: undefined as unknown }
            } catch (error) {
                return { entryPoint, version: undefined, error }
            }
        })
    )

    for (const { entryPoint, version, error } of results) {
        if (error !== undefined) {
            logger?.warn(
                { entryPoint, err: error },
                "Failed to probe EntryPoint version on chain; falling back to address prefix and UserOperation shape"
            )
            continue
        }

        if (!version) {
            logger?.warn(
                { entryPoint },
                "Could not detect EntryPoint version on chain; falling back to address prefix and UserOperation shape"
            )
            continue
        }

        const normalized = entryPoint.toLowerCase()
        versions.set(normalized, version)
        const prefixHint = getPrefixVersionHint(normalized)
        if (prefixHint && prefixHint !== version) {
            logger?.warn(
                { entryPoint, detectedVersion: version, prefixHint },
                "Detected EntryPoint version differs from address prefix"
            )
        } else {
            logger?.info(
                { entryPoint, version },
                "Detected EntryPoint version on chain"
            )
        }
    }

    return versions
}
