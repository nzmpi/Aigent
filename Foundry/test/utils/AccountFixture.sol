// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../../src/AgentAccount.sol";
import {AgentAccountFactory} from "../../src/AgentAccountFactory.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Shared setup: one funded account with a USDC policy, one session key and two allowed recipients.
abstract contract AccountFixture is Test {
    uint128 internal constant PER_PAYMENT = 100e6;
    uint128 internal constant PER_WINDOW = 250e6;
    uint256 internal constant FUNDING = 10_000e6;

    AgentAccountFactory internal factory;
    AgentAccount internal account;
    MockUSDC internal usdc;
    MockUSDC internal otherToken; // funded but never allowed

    address internal owner;
    uint256 internal ownerPk;
    address internal sessionKey;
    uint256 internal sessionPk;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");

    uint256 internal nextRequest;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        (owner, ownerPk) = makeAddrAndKey("owner");
        (sessionKey, sessionPk) = makeAddrAndKey("session");

        factory = new AgentAccountFactory();
        account = AgentAccount(factory.deploy(owner, bytes32("agent-1")));
        usdc = new MockUSDC();
        otherToken = new MockUSDC();
        usdc.mint(address(account), FUNDING);
        otherToken.mint(address(account), FUNDING);

        vm.startPrank(owner);
        account.setPolicy(address(usdc), AgentAccount.Policy(true, PER_PAYMENT, PER_WINDOW));
        account.addSessionKey(sessionKey, block.timestamp + 30 days);
        account.addRecipient(alice);
        account.addRecipient(bob);
        vm.stopPrank();
    }

    function _intent(address recipient, uint256 amount) internal returns (AgentAccount.PaymentIntent memory) {
        return _intentFor(account, address(usdc), recipient, amount);
    }

    function _intentFor(AgentAccount acc, address token, address recipient, uint256 amount)
        internal
        returns (AgentAccount.PaymentIntent memory)
    {
        return AgentAccount.PaymentIntent({
            account: address(acc),
            token: token,
            recipient: recipient,
            amount: amount,
            requestId: keccak256(abi.encode("request", nextRequest++)),
            deadline: block.timestamp + 1 hours
        });
    }

    function _sign(AgentAccount acc, uint256 pk, AgentAccount.PaymentIntent memory intent)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, acc.hashIntent(intent));
        return abi.encodePacked(r, s, v);
    }
}
