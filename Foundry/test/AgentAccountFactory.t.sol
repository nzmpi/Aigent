// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {AgentAccountFactory} from "../src/AgentAccountFactory.sol";
import {Test} from "forge-std/Test.sol";

contract AgentAccountFactoryTest is Test {
    AgentAccountFactory internal factory = new AgentAccountFactory();

    function testFuzz_predictMatchesDeploy(address owner, bytes32 agentId) public {
        vm.assume(owner != address(0));
        address predicted = factory.predict(owner, agentId);
        assertEq(predicted.code.length, 0);

        vm.expectEmit(address(factory));
        emit AgentAccountFactory.AccountCreated(owner, agentId, predicted);
        address account = factory.deploy(owner, agentId);

        assertEq(account, predicted);
        assertEq(AgentAccount(account).owner(), owner);
    }

    function test_distinctAgentsAndOwners() public {
        address a = factory.deploy(address(1), bytes32("a"));
        address b = factory.deploy(address(1), bytes32("b"));
        address c = factory.deploy(address(2), bytes32("a"));
        assertTrue(a != b && a != c && b != c);
    }

    function test_redeployReverts() public {
        factory.deploy(address(1), bytes32("a"));
        vm.expectRevert();
        factory.deploy(address(1), bytes32("a"));
    }

    function test_zeroOwnerReverts() public {
        vm.expectRevert(AgentAccount.ZeroAddress.selector);
        factory.deploy(address(0), bytes32("a"));
    }
}
