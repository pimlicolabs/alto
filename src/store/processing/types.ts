import type { UserOpInfo, UserOperation } from "@alto/types"
import type { Hex } from "viem"
import type { ConflictType } from "../types"

export interface ProcessingStore {
    // Returns the userOps that were added. A userOp isn't added if its nonce, or
    // its sender's deployment, is already being processed.
    addProcessing(userOpInfos: UserOpInfo[]): Promise<UserOpInfo[]>
    removeProcessing(userOpInfos: UserOpInfo[]): Promise<void>
    isProcessing(userOpHash: Hex): Promise<boolean>
    wouldConflict(userOp: UserOperation): Promise<ConflictType | undefined>
    flush(): Promise<UserOpInfo[]>
    clearAllProcessing(): Promise<void>
}
