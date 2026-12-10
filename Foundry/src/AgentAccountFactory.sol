// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "./AgentAccount.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";

/**
 * @title AgentAccountFactory
 * @author https://github.com/nzmpi
 * @notice Deploys AgentAccounts with CREATE2 from (owner, agentId, nonce), so the address is known before deploy.
 * The nonce lets one owner deploy several accounts for the same agent.
 * @dev Permissionless: the address depends on the owner, so anyone deploying it only creates the owner's
 * own account. Deploying the same (owner, agentId, nonce) twice reverts.
 */
contract AgentAccountFactory {
    event AccountCreated(address indexed owner, bytes32 indexed agentId, uint256 nonce, address account);

    function deploy(address owner, bytes32 agentId, uint256 nonce) external returns (address account) {
        account = address(new AgentAccount{salt: salt(owner, agentId, nonce)}(owner));
        emit AccountCreated(owner, agentId, nonce, account);
    }

    function predict(address owner, bytes32 agentId, uint256 nonce) external view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(AgentAccount).creationCode, abi.encode(owner)));
        return Create2.computeAddress(salt(owner, agentId, nonce), initCodeHash);
    }

    function salt(address owner, bytes32 agentId, uint256 nonce) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, agentId, nonce));
    }
}
