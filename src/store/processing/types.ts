import type { UserOpInfo, UserOperation } from "@alto/types"
import type { Hex } from "viem"
import type { ConflictType } from "../types"

export interface ProcessingStore {
    addProcessing(userOpInfos: UserOpInfo[]): Promise<void>
    // Returns false if the sender's nonce or deployment is already claimed.
    claimForSendNow(userOp: UserOperation): Promise<boolean>
    removeProcessing(userOpInfos: UserOpInfo[]): Promise<void>
    isProcessing(userOpHash: Hex): Promise<boolean>
    wouldConflict(userOp: UserOperation): Promise<ConflictType | undefined>
    flush(): Promise<UserOpInfo[]>
    clearAllProcessing(): Promise<void>
}
