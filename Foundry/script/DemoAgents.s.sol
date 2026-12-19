// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {AgentAccountFactory} from "../src/AgentAccountFactory.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {Script, console} from "forge-std/Script.sol";

/// @notice Creates and funds N demo agents; run `Deploy` first. Writes `deployments/demo-agents.json`.
/// Required env: OWNER_PRIVATE_KEY, DEMO_MNEMONIC (anvil's well-known one).
/// Optional env (defaults): N_AGENTS=3, AGENT_NONCE=0 (bump to redeploy), AGENT_USDC_FUND=1000e6,
/// AGENT_ETH_FUND=1 ether, USDC_MAX_PER_PAYMENT=100e6, USDC_MAX_PER_WINDOW=500e6,
/// ETH_MAX_PER_PAYMENT=0.1 ether, ETH_MAX_PER_WINDOW=0.5 ether, SESSION_KEY_TTL=2592000 (30 days).
/// Demo recipients = mnemonic indices 2 and 3 (anvil #2, #3), allowlisted for USDC and ETH.
/// Session key of agent i = mnemonic index 10 + i.
contract DemoAgents is Script {
    MockUSDC usdc;
    AgentAccountFactory factory;
    address owner;
    string mnemonic;
    uint256 nonce;
    uint256 usdcFund;
    uint256 ethFund;
    uint256 ttl;
    AgentAccount.PolicyUpdate[] pol;
    AgentAccount.RecipientUpdate[] rec;

    function run() external {
        string memory file = vm.readFile("deployments/anvil.json");
        usdc = MockUSDC(vm.parseJsonAddress(file, ".usdc"));
        factory = AgentAccountFactory(vm.parseJsonAddress(file, ".factory"));

        uint256 ownerKey = vm.envUint("OWNER_PRIVATE_KEY");
        owner = vm.addr(ownerKey);
        mnemonic = vm.envString("DEMO_MNEMONIC");
        nonce = vm.envOr("AGENT_NONCE", uint256(0));
        usdcFund = vm.envOr("AGENT_USDC_FUND", uint256(1000e6));
        ethFund = vm.envOr("AGENT_ETH_FUND", uint256(1 ether));
        ttl = vm.envOr("SESSION_KEY_TTL", uint256(30 days));
        _buildPolicies();

        uint256 n = vm.envOr("N_AGENTS", uint256(3));
        address[] memory accounts = new address[](n);
        bytes32[] memory agentIds = new bytes32[](n);
        address[] memory sessionKeys = new address[](n);

        vm.startBroadcast(ownerKey);
        for (uint256 i; i < n; ++i) {
            agentIds[i] = keccak256(abi.encodePacked("demo-agent-", i));
            sessionKeys[i] = vm.addr(vm.deriveKey(mnemonic, uint32(10 + i)));
            accounts[i] = _setupAgent(agentIds[i], sessionKeys[i]);
            console.log("agent", i, accounts[i]);
        }
        vm.stopBroadcast();

        string memory k = "demo";
        vm.serializeAddress(k, "owner", owner);
        vm.serializeBytes32(k, "agentIds", agentIds);
        vm.serializeAddress(k, "sessionKeys", sessionKeys);
        vm.serializeUint(k, "nonce", nonce);
        string memory json = vm.serializeAddress(k, "accounts", accounts);
        vm.writeJson(json, "deployments/demo-agents.json");
    }

    function _setupAgent(bytes32 agentId, address sessionKey) internal returns (address) {
        AgentAccount acc = AgentAccount(payable(factory.deploy(owner, agentId, nonce)));
        usdc.mint(address(acc), usdcFund);
        (bool ok,) = address(acc).call{value: ethFund}("");
        require(ok, "eth fund failed");
        acc.setPolicies(pol);
        acc.setRecipients(rec);
        acc.addSessionKey(sessionKey, block.timestamp + ttl);
        return address(acc);
    }

    function _buildPolicies() internal {
        pol.push(
            AgentAccount.PolicyUpdate(
                address(usdc),
                AgentAccount.Policy(
                    true,
                    SafeCast.toUint128(vm.envOr("USDC_MAX_PER_PAYMENT", uint256(100e6))),
                    SafeCast.toUint128(vm.envOr("USDC_MAX_PER_WINDOW", uint256(500e6)))
                )
            )
        );
        pol.push(
            AgentAccount.PolicyUpdate(
                address(0),
                AgentAccount.Policy(
                    true,
                    SafeCast.toUint128(vm.envOr("ETH_MAX_PER_PAYMENT", uint256(0.1 ether))),
                    SafeCast.toUint128(vm.envOr("ETH_MAX_PER_WINDOW", uint256(0.5 ether)))
                )
            )
        );
        for (uint256 j; j < 2; ++j) {
            address r = vm.addr(vm.deriveKey(mnemonic, uint32(2 + j)));
            rec.push(AgentAccount.RecipientUpdate(address(usdc), r, true));
            rec.push(AgentAccount.RecipientUpdate(address(0), r, true));
        }
    }
}
