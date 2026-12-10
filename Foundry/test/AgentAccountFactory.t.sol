// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {AgentAccountFactory} from "../src/AgentAccountFactory.sol";
import {Test} from "forge-std/Test.sol";

contract AgentAccountFactoryTest is Test {
    AgentAccountFactory internal factory = new AgentAccountFactory();

    function testFuzz_predictMatchesDeploy(address owner, bytes32 agentId, uint256 nonce) public {
        vm.assume(owner != address(0));
        address predicted = factory.predict(owner, agentId, nonce);
        assertEq(predicted.code.length, 0);

        vm.expectEmit(address(factory));
        emit AgentAccountFactory.AccountCreated(owner, agentId, nonce, predicted);
        address account = factory.deploy(owner, agentId, nonce);

        assertEq(account, predicted);
        assertEq(AgentAccount(payable(account)).owner(), owner);
    }

    function test_saltIsHashOfTriple() public view {
        assertEq(factory.salt(address(1), bytes32("a"), 7), keccak256(abi.encode(address(1), bytes32("a"), uint256(7))));
    }

    function test_distinctAgentsOwnersAndNonces() public {
        address a = factory.deploy(address(1), bytes32("a"), 0);
        address b = factory.deploy(address(1), bytes32("b"), 0);
        address c = factory.deploy(address(2), bytes32("a"), 0);
        address d = factory.deploy(address(1), bytes32("a"), 1);
        assertTrue(a != b && a != c && a != d && b != c && b != d && c != d);
    }

    function testFuzz_sameOwnerAgentNewNonce(uint256 n1, uint256 n2) public {
        vm.assume(n1 != n2);
        address a = factory.deploy(address(1), bytes32("a"), n1);
        address b = factory.deploy(address(1), bytes32("a"), n2);
        assertTrue(a != b);
        assertEq(AgentAccount(payable(a)).owner(), AgentAccount(payable(b)).owner());
    }

    function test_redeployReverts() public {
        factory.deploy(address(1), bytes32("a"), 0);
        vm.expectRevert();
        factory.deploy(address(1), bytes32("a"), 0);
    }

    function test_zeroOwnerReverts() public {
        vm.expectRevert(AgentAccount.ZeroAddress.selector);
        factory.deploy(address(0), bytes32("a"), 0);
    }
}
