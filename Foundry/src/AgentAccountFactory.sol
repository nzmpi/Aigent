// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "./AgentAccount.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";

/**
 * @title AgentAccountFactory
 * @author https://github.com/nzmpi
 * @notice Deploys one AgentAccount per (owner, agentId) with CREATE2, so the address is known before deploy.
 * @dev Permissionless: the address depends on the owner, so anyone deploying it only creates the owner's
 * own account. Deploying the same (owner, agentId) twice reverts.
 */
contract AgentAccountFactory {
    event AccountCreated(address indexed owner, bytes32 indexed agentId, address account);

    function deploy(address owner, bytes32 agentId) external returns (address account) {
        account = address(new AgentAccount{salt: salt(owner, agentId)}(owner));
        emit AccountCreated(owner, agentId, account);
    }

    function predict(address owner, bytes32 agentId) external view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(AgentAccount).creationCode, abi.encode(owner)));
        return Create2.computeAddress(salt(owner, agentId), initCodeHash);
    }

    function salt(address owner, bytes32 agentId) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, agentId));
    }
}
