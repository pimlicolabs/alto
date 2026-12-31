import {
    type Address,
    type Hex,
    type StateOverride,
    getCreateAddress,
    keccak256,
    pad,
    toHex
} from "viem"
import type { EntryPointVersion } from "viem/account-abstraction"

import entryPointOverride06 from "../contracts/EntryPointFilterOpsOverride.sol/EntryPointFilterOpsOverride06.json" with {
    type: "json"
}
import entryPointOverride07 from "../contracts/EntryPointFilterOpsOverride.sol/EntryPointFilterOpsOverride07.json" with {
    type: "json"
}
import entryPointOverride08 from "../contracts/EntryPointFilterOpsOverride.sol/EntryPointFilterOpsOverride08.json" with {
    type: "json"
}
import entryPointOverride09 from "../contracts/EntryPointFilterOpsOverride.sol/EntryPointFilterOpsOverride09.json" with {
    type: "json"
}

export const getSenderCreatorOverride = (entryPoint: Address) => {
    const slot = keccak256(toHex("SENDER_CREATOR"))
    const value = pad(
        getCreateAddress({
            from: entryPoint,
            nonce: 1n
        }),
        { size: 32 }
    )

    return {
        slot,
        value
    }
}

export const getFilterOpsStateOverride = ({
    version,
    entryPoint,
    baseFeePerGas,
    blockTime = 0
}: {
    version: EntryPointVersion
    entryPoint: Address
    baseFeePerGas: bigint
    // Block time in ms. When set, userOps expiring within one block fail.
    blockTime?: number
}): StateOverride => {
    const senderCreatorOverride = getSenderCreatorOverride(entryPoint)
    const baseFeeSlot = keccak256(toHex("BLOCK_BASE_FEE_PER_GAS"))
    const baseFeeValue = toHex(baseFeePerGas, { size: 32 })

    // Get current timestamp in seconds (block.timestamp is in seconds)
    const timestampSlot = keccak256(toHex("BLOCK_TIMESTAMP"))
    const timestamp = Math.floor(Date.now() / 1000)
    const timestampValue = toHex(timestamp, { size: 32 })

    // validUntil is checked against this timestamp, validAfter against the current one
    const nextBlockTimestampSlot = keccak256(toHex("NEXT_BLOCK_TIMESTAMP"))
    const nextBlockTimestamp = timestamp + Math.ceil(blockTime / 1000)
    const nextBlockTimestampValue = toHex(nextBlockTimestamp, { size: 32 })

    let code: Hex
    switch (version) {
        case "0.9": {
            code = entryPointOverride09.deployedBytecode.object as Hex
            break
        }
        case "0.8": {
            code = entryPointOverride08.deployedBytecode.object as Hex
            break
        }
        case "0.7": {
            code = entryPointOverride07.deployedBytecode.object as Hex
            break
        }
        default: {
            code = entryPointOverride06.deployedBytecode.object as Hex
        }
    }

    return [
        {
            address: entryPoint,
            code,
            stateDiff: [
                {
                    slot: senderCreatorOverride.slot,
                    value: senderCreatorOverride.value
                },
                {
                    slot: baseFeeSlot,
                    value: baseFeeValue
                },
                {
                    slot: timestampSlot,
                    value: timestampValue
                },
                {
                    slot: nextBlockTimestampSlot,
                    value: nextBlockTimestampValue
                }
            ]
        }
    ]
}
