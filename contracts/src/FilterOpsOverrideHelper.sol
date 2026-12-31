// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin-v4.8.3/contracts/utils/StorageSlot.sol";
import "./SimulationOverrideHelper.sol";

// Helpers used only by the EntryPointFilterOpsOverride contracts.
// Add new ones here, not in SimulationOverrideHelper: changing that file would require redeploying EntryPointSimulations.
library FilterOpsOverrideHelper {
    bytes32 private constant NEXT_BLOCK_TIMESTAMP_SLOT = keccak256("NEXT_BLOCK_TIMESTAMP");

    // Get the expected timestamp of the next block, which validUntil is checked against
    // Returns the overridden value if set, otherwise returns the effective block timestamp
    function getNextBlockTimestamp() internal view returns (uint256) {
        uint256 timestamp = StorageSlot.getUint256Slot(NEXT_BLOCK_TIMESTAMP_SLOT).value;
        return timestamp == 0 ? SimulationOverrideHelper.getBlockTimestamp() : timestamp;
    }
}
