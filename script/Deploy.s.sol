// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script} from "forge-std/Script.sol";
import {TriArbExecutor} from "../src/TriArbExecutor.sol";

contract Deploy is Script {
    function run() external returns (TriArbExecutor executor) {
        address owner = vm.envAddress("OWNER");
        address operator = vm.envAddress("OPERATOR");
        vm.startBroadcast();
        executor = new TriArbExecutor(owner, operator);
        vm.stopBroadcast();
    }
}
