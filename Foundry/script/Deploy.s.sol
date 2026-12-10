// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccountFactory} from "../src/AgentAccountFactory.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {Script} from "forge-std/Script.sol";

/// @notice Deploys MockUSDC and the factory, writes addresses to `deployments/anvil.json`.
/// Env: DEPLOYER_PRIVATE_KEY.
contract Deploy is Script {
    function run() external {
        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        MockUSDC usdc = new MockUSDC();
        AgentAccountFactory factory = new AgentAccountFactory();
        vm.stopBroadcast();

        vm.createDir("deployments", true);
        string memory k = "deploy";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "usdc", address(usdc));
        string memory json = vm.serializeAddress(k, "factory", address(factory));
        vm.writeJson(json, "deployments/anvil.json");
    }
}
