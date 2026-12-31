import type { UserOpInfo, UserOperation } from "@alto/types"
import type { Hex } from "viem"
import type { ConflictType } from "../types"

export type ProcessingConflict =
    | "already_known"
    | Exclude<ConflictType, "conflicting_7702_auth">

export interface ProcessingStore {
    addProcessing(userOpInfos: UserOpInfo[]): Promise<void>
    // Atomically checks for conflicts and marks the userOp as processing.
    // Returns the conflict if there is one, in which case nothing is marked.
    addProcessingForSendNow(
        userOpInfo: UserOpInfo
    ): Promise<ProcessingConflict | undefined>
    removeProcessing(userOpInfos: UserOpInfo[]): Promise<void>
    isProcessing(userOpHash: Hex): Promise<boolean>
    wouldConflict(userOp: UserOperation): Promise<ConflictType | undefined>
    flush(): Promise<UserOpInfo[]>
    clearAllProcessing(): Promise<void>
}
