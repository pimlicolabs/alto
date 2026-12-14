// Paymaster that only sponsors userOperations with a zero callGasLimit.
//
// validatePaymasterUserOp reads the fifth word of the userOperation. This is
// callGasLimit for EntryPoint 0.6 and accountGasLimits for later versions
// (verificationGasLimit in the upper 16 bytes, callGasLimit in the lower 16
// bytes). It reverts if the lower 16 bytes are not zero, otherwise it returns
// an empty context and a zero validationData.

import {
    http,
    type Address,
    type Hex,
    concat,
    createPublicClient,
    createTestClient,
    parseAbi,
    parseEther
} from "viem"
import { foundry } from "viem/chains"
import { getAnvilWalletClient } from "./utils/index.js"

const ZERO_CALL_GAS_LIMIT_PAYMASTER: Address =
    "0x5c0a11da7a5c0a11da7a5c0a11da7a5c0a11da7a"

const ZERO_CALL_GAS_LIMIT_PAYMASTER_BYTECODE: Hex = concat([
    "0x600435", // PUSH1 0x04, CALLDATALOAD (offset of the userOperation)
    "0x608401", // PUSH1 0x84, ADD (skip the selector and four words)
    "0x35", // CALLDATALOAD (fifth word of the userOperation)
    "0x6fffffffffffffffffffffffffffffffff16", // PUSH16 mask, AND (callGasLimit)
    "0x602657", // PUSH1 0x26, JUMPI (revert if callGasLimit is not zero)
    "0x6040600052", // PUSH1 0x40, PUSH1 0x00, MSTORE (offset of the context)
    "0x60606000f3", // PUSH1 0x60, PUSH1 0x00, RETURN
    "0x5b60006000fd" // JUMPDEST, PUSH1 0x00, PUSH1 0x00, REVERT
])

export const deployZeroCallGasLimitPaymaster = async ({
    entryPoint,
    anvilRpc
}: {
    entryPoint: Address
    anvilRpc: string
}): Promise<Address> => {
    const publicClient = createPublicClient({
        transport: http(anvilRpc),
        chain: foundry
    })

    const anvilClient = createTestClient({
        transport: http(anvilRpc),
        chain: foundry,
        mode: "anvil"
    })

    await anvilClient.setCode({
        address: ZERO_CALL_GAS_LIMIT_PAYMASTER,
        bytecode: ZERO_CALL_GAS_LIMIT_PAYMASTER_BYTECODE
    })

    const walletClient = getAnvilWalletClient({
        addressIndex: 0,
        anvilRpc
    })

    const depositHash = await walletClient.writeContract({
        address: entryPoint,
        abi: parseAbi(["function depositTo(address account) payable"]),
        functionName: "depositTo",
        args: [ZERO_CALL_GAS_LIMIT_PAYMASTER],
        value: parseEther("1")
    })
    // anvil returns the hash before the block is mined
    await publicClient.waitForTransactionReceipt({ hash: depositHash })

    return ZERO_CALL_GAS_LIMIT_PAYMASTER
}
