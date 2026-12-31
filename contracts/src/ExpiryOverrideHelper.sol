// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin-v4.8.3/contracts/utils/StorageSlot.sol";
import "./SimulationOverrideHelper.sol";

// Kept separate from SimulationOverrideHelper because that file is part of the EntryPointSimulations sources:
// editing it changes their metadata hash and therefore their deterministic deployment addresses.
library ExpiryOverrideHelper {
    bytes32 private constant EXPIRY_TIMESTAMP_SLOT = keccak256("EXPIRY_TIMESTAMP");

    // Get the timestamp that validUntil is checked against
    // Returns the overridden value if set, otherwise returns the effective block timestamp
    function getExpiryTimestamp() internal view returns (uint256) {
        uint256 timestamp = StorageSlot.getUint256Slot(EXPIRY_TIMESTAMP_SLOT).value;
        return timestamp == 0 ? SimulationOverrideHelper.getBlockTimestamp() : timestamp;
    }
}
