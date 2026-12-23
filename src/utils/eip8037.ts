import { type Hex, hexToBigInt, isHex } from "viem"

// EIP-8037 state gas for the first write to an empty storage slot
// (64 bytes * CPSB (1530))
export const EIP8037_NEW_SLOT_STATE_GAS = 97_920n

// EIP-7825 cap on a transaction's regular gas. Under EIP-8037, transaction
// gas above it is the state gas reservoir
export const TX_MAX_GAS_LIMIT = 16_777_216n

// The state gas reservoir is a transaction's gas above TX_MAX_GAS_LIMIT
export const getReservoirGas = (gas: bigint): bigint =>
    gas > TX_MAX_GAS_LIMIT ? gas - TX_MAX_GAS_LIMIT : 0n

type RpcError = { code: number; message: string; data?: unknown }

type RpcResponse = { result?: unknown; error?: RpcError }

type SimulatedCall = {
    status: Hex
    returnData: Hex
    error?: RpcError
}

// eth_call runs all of its gas as regular gas, with no state gas reservoir.
// eth_simulateV1 with validation splits gas like a transaction does, so an
// eth_call above TX_MAX_GAS_LIMIT is simulated there. Returns the
// eth_simulateV1 params for such a call, or undefined for any other request.
export const getReservoirSimulationParams = ({
    method,
    params
}: {
    method: string
    params?: unknown
}): unknown[] | undefined => {
    if (method !== "eth_call" || !Array.isArray(params)) {
        return undefined
    }

    const [call, block, stateOverrides, blockOverrides]: unknown[] = params
    const gas = (call as { gas?: unknown } | undefined)?.gas

    if (!isHex(gas) || hexToBigInt(gas) <= TX_MAX_GAS_LIMIT) {
        return undefined
    }

    return [
        {
            blockStateCalls: [
                {
                    // Validation rejects a gas price under the base fee, and
                    // simulation calls don't set one
                    blockOverrides: {
                        ...(blockOverrides ?? {}),
                        baseFeePerGas: "0x0"
                    },
                    ...(stateOverrides ? { stateOverrides } : {}),
                    calls: [call]
                }
            ],
            validation: true
        },
        block ?? "latest"
    ]
}

// Turns an eth_simulateV1 response for one call into the eth_call response
// for that call
export const fromReservoirSimulationResponse = ({
    result,
    error
}: RpcResponse): RpcResponse => {
    if (error) {
        return { error }
    }

    const [block]: unknown[] = Array.isArray(result) ? result : []
    const call = (block as { calls?: SimulatedCall[] } | undefined)?.calls?.[0]

    if (!call) {
        return {
            error: { code: -32603, message: "eth_simulateV1 returned no call" }
        }
    }

    if (hexToBigInt(call.status) === 1n) {
        return { result: call.returnData }
    }

    return {
        error: call.error ?? {
            code: 3,
            message: "execution reverted",
            data: call.returnData
        }
    }
}
