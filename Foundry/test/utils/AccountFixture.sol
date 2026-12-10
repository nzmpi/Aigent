// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../../src/AgentAccount.sol";
import {AgentAccountFactory} from "../../src/AgentAccountFactory.sol";
import {MockUSDC} from "../../src/MockUSDC.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Shared setup: one account funded with USDC and ETH, the same caps for both, one session key.
/// Allowlist: alice for USDC and ETH, bob for USDC only.
abstract contract AccountFixture is Test {
    uint128 internal constant PER_PAYMENT = 100e6;
    uint128 internal constant PER_WINDOW = 250e6;
    uint256 internal constant FUNDING = 10_000e6;
    address internal constant ETH = address(0);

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
        account = AgentAccount(payable(factory.deploy(owner, bytes32("agent-1"), 0)));
        usdc = new MockUSDC();
        otherToken = new MockUSDC();
        usdc.mint(address(account), FUNDING);
        otherToken.mint(address(account), FUNDING);
        vm.deal(address(account), FUNDING);

        vm.startPrank(owner);
        AgentAccount.PolicyUpdate[] memory policies = new AgentAccount.PolicyUpdate[](2);
        policies[0] = AgentAccount.PolicyUpdate(address(usdc), AgentAccount.Policy(true, PER_PAYMENT, PER_WINDOW));
        policies[1] = AgentAccount.PolicyUpdate(ETH, AgentAccount.Policy(true, PER_PAYMENT, PER_WINDOW));
        account.setPolicies(policies);
        account.addSessionKey(sessionKey, block.timestamp + 30 days);
        AgentAccount.RecipientUpdate[] memory recipients = new AgentAccount.RecipientUpdate[](3);
        recipients[0] = AgentAccount.RecipientUpdate(address(usdc), alice, true);
        recipients[1] = AgentAccount.RecipientUpdate(address(usdc), bob, true);
        recipients[2] = AgentAccount.RecipientUpdate(ETH, alice, true);
        account.setRecipients(recipients);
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

    function _policy(address token, AgentAccount.Policy memory p)
        internal
        pure
        returns (AgentAccount.PolicyUpdate[] memory updates)
    {
        updates = new AgentAccount.PolicyUpdate[](1);
        updates[0] = AgentAccount.PolicyUpdate(token, p);
    }

    function _recipient(address token, address recipient, bool allowed)
        internal
        pure
        returns (AgentAccount.RecipientUpdate[] memory updates)
    {
        updates = new AgentAccount.RecipientUpdate[](1);
        updates[0] = AgentAccount.RecipientUpdate(token, recipient, allowed);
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
