// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {AccountFixture} from "./utils/AccountFixture.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Minimal ERC-1271 wallet owned by one EOA, to check D4 (contract owners).
contract MockSmartWallet is IERC1271 {
    address internal immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        return ECDSA.recover(hash, sig) == signer ? IERC1271.isValidSignature.selector : bytes4(0);
    }
}

/// @dev ETH recipient that calls back into the account once, with a prepared call, while receiving.
contract ReentrantRecipient {
    address internal target;
    bytes internal callback;
    bool public reentered;
    bool public callbackOk;
    bytes public callbackRet;

    function arm(address target_, bytes calldata callback_) external {
        target = target_;
        callback = callback_;
    }

    receive() external payable {
        if (reentered) return;
        reentered = true;
        (callbackOk, callbackRet) = target.call(callback);
    }
}

contract EthRejecter {}

contract AgentAccountTest is AccountFixture {
    /* ------------------------------- happy paths ------------------------------- */

    function test_pay() public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 40e6);
        vm.expectEmit(address(account));
        emit AgentAccount.Paid(intent.requestId, address(usdc), alice, 40e6, false);
        account.pay(intent, _sign(account, sessionPk, intent));

        assertEq(usdc.balanceOf(alice), 40e6);
        assertTrue(account.used(intent.requestId));
        assertEq(account.spentInWindow(address(usdc)), 40e6);
    }

    /// @dev Pins the EIP-712 encoding the backend and the wallet must reproduce.
    function test_hashIntent_matchesEip712() public {
        AgentAccount.PaymentIntent memory i = _intent(alice, 1e6);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AgentAccount"),
                keccak256("1"),
                block.chainid,
                address(account)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "PaymentIntent(address account,address token,address recipient,uint256 amount,bytes32 requestId,uint256 deadline)"
                ),
                i.account,
                i.token,
                i.recipient,
                i.amount,
                i.requestId,
                i.deadline
            )
        );
        assertEq(account.hashIntent(i), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_payWithApproval_skipsCapsAllowlistAndWindow() public {
        AgentAccount.PaymentIntent memory intent = _intent(stranger, 5_000e6);
        account.payWithApproval(intent, _sign(account, ownerPk, intent));

        assertEq(usdc.balanceOf(stranger), 5_000e6);
        assertEq(account.spentInWindow(address(usdc)), 0);
        // The session key still has its whole window.
        _payFull(PER_WINDOW);
    }

    function test_payWithApproval_erc1271Owner() public {
        MockSmartWallet wallet = new MockSmartWallet(owner);
        AgentAccount acc = AgentAccount(payable(factory.deploy(address(wallet), bytes32("agent-1"), 0)));
        usdc.mint(address(acc), 10e6);
        vm.prank(address(wallet));
        acc.setPolicies(_policy(address(usdc), AgentAccount.Policy(true, 0, 0)));

        AgentAccount.PaymentIntent memory intent = _intentFor(acc, address(usdc), alice, 10e6);
        acc.payWithApproval(intent, _sign(acc, ownerPk, intent));
        assertEq(usdc.balanceOf(alice), 10e6);
    }

    function test_withdraw() public {
        vm.prank(owner);
        account.withdraw(address(usdc), owner, 1_000e6);
        assertEq(usdc.balanceOf(owner), 1_000e6);
    }

    /// @dev Zero recipient or withdraw target would burn ETH, so both revert; removing zero is allowed.
    function test_zeroRecipientAndWithdrawTargetRevert() public {
        vm.startPrank(owner);
        vm.expectRevert(AgentAccount.ZeroAddress.selector);
        account.setRecipients(_recipient(ETH, address(0), true));
        account.setRecipients(_recipient(ETH, address(0), false));
        vm.expectRevert(AgentAccount.ZeroAddress.selector);
        account.withdraw(ETH, address(0), 1);
        vm.expectRevert(AgentAccount.ZeroAddress.selector);
        account.withdraw(address(usdc), address(0), 1);
        vm.stopPrank();
    }

    /* ------------------------------- native ETH ------------------------------- */

    function test_receiveEmits() public {
        vm.deal(bob, 1 ether);
        vm.expectEmit(address(account));
        emit AgentAccount.Received(bob, 1 ether);
        vm.prank(bob);
        (bool ok,) = address(account).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(account).balance, FUNDING + 1 ether);
    }

    /// @dev `receive` fits the 2300-gas stipend: `gas: 0` plus value is exactly what `transfer`/`send` forward.
    function test_receiveWithinTransferStipend() public {
        vm.expectEmit(address(account));
        emit AgentAccount.Received(address(this), 1 ether);
        (bool ok,) = address(account).call{value: 1 ether, gas: 0}("");
        assertTrue(ok);
        assertEq(address(account).balance, FUNDING + 1 ether);
    }

    function test_payEth() public {
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, alice, 40e6);
        vm.expectEmit(address(account));
        emit AgentAccount.Paid(intent.requestId, ETH, alice, 40e6, false);
        account.pay(intent, _sign(account, sessionPk, intent));

        assertEq(alice.balance, 40e6);
        assertEq(address(account).balance, FUNDING - 40e6);
        assertEq(account.spentInWindow(ETH), 40e6);
        assertEq(account.spentInWindow(address(usdc)), 0);
    }

    function test_payWithApprovalEth() public {
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, stranger, 5_000e6);
        account.payWithApproval(intent, _sign(account, ownerPk, intent));
        assertEq(stranger.balance, 5_000e6);
        assertEq(account.spentInWindow(ETH), 0);
    }

    function test_withdrawEth() public {
        vm.expectEmit(address(account));
        emit AgentAccount.Withdrawn(ETH, owner, 1_000e6);
        vm.prank(owner);
        account.withdraw(ETH, owner, 1_000e6);
        assertEq(owner.balance, 1_000e6);
    }

    /// @dev ETH has its own window: a full USDC window does not block ETH, and the ETH caps hold.
    function test_I1_ethCapsAndWindowPerToken() public {
        _payFull(PER_WINDOW);
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, alice, uint256(PER_PAYMENT) + 1);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.OverPaymentCap.selector);
        account.pay(intent, sig);

        for (uint256 i; i < 2; ++i) {
            intent = _intentFor(account, ETH, alice, PER_PAYMENT);
            account.pay(intent, _sign(account, sessionPk, intent));
        }
        intent = _intentFor(account, ETH, alice, PER_WINDOW - 2 * PER_PAYMENT + 1);
        sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.OverWindowCap.selector);
        account.pay(intent, sig);
    }

    function test_payEthToRejecterReverts() public {
        address rejecter = address(new EthRejecter());
        vm.prank(owner);
        account.setRecipients(_recipient(ETH, rejecter, true));
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, rejecter, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert();
        account.pay(intent, sig);
        assertFalse(account.used(intent.requestId));
    }

    /// @dev A recipient replaying its own intent from `receive` hits `used`, already set.
    function test_reentrantEthRecipientCannotReplay() public {
        ReentrantRecipient r = _reentrant();
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, address(r), 50e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        r.arm(address(account), abi.encodeCall(AgentAccount.pay, (intent, sig)));

        account.pay(intent, sig);
        _assertCallbackReverted(r, AgentAccount.AlreadyUsed.selector);
        assertEq(address(r).balance, 50e6);

        // Same through the approval path.
        ReentrantRecipient r2 = _reentrant();
        intent = _intentFor(account, ETH, address(r2), 500e6);
        sig = _sign(account, ownerPk, intent);
        r2.arm(address(account), abi.encodeCall(AgentAccount.payWithApproval, (intent, sig)));
        account.payWithApproval(intent, sig);
        _assertCallbackReverted(r2, AgentAccount.AlreadyUsed.selector);
        assertEq(address(r2).balance, 500e6);
    }

    /// @dev A recipient paying itself again from `receive` sees the window spend already counted.
    function test_reentrantEthRecipientCannotExceedWindow() public {
        ReentrantRecipient r = _reentrant();
        AgentAccount.PaymentIntent memory first = _intentFor(account, ETH, alice, PER_PAYMENT);
        account.pay(first, _sign(account, sessionPk, first));

        AgentAccount.PaymentIntent memory outer = _intentFor(account, ETH, address(r), PER_PAYMENT);
        AgentAccount.PaymentIntent memory inner = _intentFor(account, ETH, address(r), PER_PAYMENT);
        r.arm(address(account), abi.encodeCall(AgentAccount.pay, (inner, _sign(account, sessionPk, inner))));

        account.pay(outer, _sign(account, sessionPk, outer));
        _assertCallbackReverted(r, AgentAccount.OverWindowCap.selector);
        assertEq(account.spentInWindow(ETH), 2 * uint256(PER_PAYMENT));
        assertEq(address(r).balance, PER_PAYMENT);
    }

    /* ------------------------------- I1: caps ------------------------------- */

    function testFuzz_I1_perPaymentCap(uint256 amount) public {
        amount = bound(amount, uint256(PER_PAYMENT) + 1, FUNDING);
        AgentAccount.PaymentIntent memory intent = _intent(alice, amount);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.OverPaymentCap.selector);
        account.pay(intent, sig);
    }

    /// @dev Any sequence of session payments in one window sums to at most the window cap.
    function testFuzz_I1_windowCap(uint256[8] memory amounts) public {
        uint256 total;
        for (uint256 i; i < amounts.length; ++i) {
            uint256 amount = bound(amounts[i], 1, PER_PAYMENT);
            AgentAccount.PaymentIntent memory intent = _intent(alice, amount);
            bytes memory sig = _sign(account, sessionPk, intent);
            if (total + amount > PER_WINDOW) {
                vm.expectRevert(AgentAccount.OverWindowCap.selector);
                account.pay(intent, sig);
            } else {
                account.pay(intent, sig);
                total += amount;
            }
        }
        assertLe(usdc.balanceOf(alice), PER_WINDOW);
        assertEq(account.spentInWindow(address(usdc)), total);
    }

    /// @dev Documents the fixed-window weakness: up to 2x the cap within seconds across a boundary.
    function test_I1_windowBoundaryAllowsTwoCaps() public {
        uint256 reset = account.windowResetAt();
        vm.warp(reset - 1);
        _payFull(PER_WINDOW);

        AgentAccount.PaymentIntent memory over = _intent(alice, 1);
        bytes memory sig = _sign(account, sessionPk, over);
        vm.expectRevert(AgentAccount.OverWindowCap.selector);
        account.pay(over, sig);

        vm.warp(reset);
        assertEq(account.spentInWindow(address(usdc)), 0);
        assertEq(account.windowResetAt(), reset + 1 days);
        _payFull(PER_WINDOW);
        assertEq(usdc.balanceOf(alice), 2 * uint256(PER_WINDOW));
    }

    /* ------------------------------- I2: allowlists ------------------------------- */

    function testFuzz_I2_recipientNotAllowed(address recipient) public {
        vm.assume(recipient != alice && recipient != bob);
        AgentAccount.PaymentIntent memory intent = _intent(recipient, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.RecipientNotAllowed.selector);
        account.pay(intent, sig);
    }

    /// @dev The allowlist is per token: bob is allowed for USDC, not for ETH.
    function test_I2_recipientAllowedPerToken() public {
        AgentAccount.PaymentIntent memory intent = _intentFor(account, ETH, bob, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.RecipientNotAllowed.selector);
        account.pay(intent, sig);

        intent = _intent(bob, 1e6);
        account.pay(intent, _sign(account, sessionPk, intent));
        assertEq(usdc.balanceOf(bob), 1e6);
    }

    function test_setRecipientsAndPoliciesBatch() public {
        AgentAccount.RecipientUpdate[] memory recipients = new AgentAccount.RecipientUpdate[](3);
        recipients[0] = AgentAccount.RecipientUpdate(ETH, bob, true);
        recipients[1] = AgentAccount.RecipientUpdate(address(otherToken), stranger, true);
        recipients[2] = AgentAccount.RecipientUpdate(address(usdc), alice, false);
        AgentAccount.PolicyUpdate[] memory policies = new AgentAccount.PolicyUpdate[](2);
        policies[0] = AgentAccount.PolicyUpdate(address(otherToken), AgentAccount.Policy(true, 1, 2));
        policies[1] = AgentAccount.PolicyUpdate(ETH, AgentAccount.Policy(false, 0, 0));

        vm.startPrank(owner);
        vm.expectEmit(address(account));
        emit AgentAccount.RecipientSet(ETH, bob, true);
        vm.expectEmit(address(account));
        emit AgentAccount.RecipientSet(address(otherToken), stranger, true);
        vm.expectEmit(address(account));
        emit AgentAccount.RecipientSet(address(usdc), alice, false);
        account.setRecipients(recipients);
        vm.expectEmit(address(account));
        emit AgentAccount.PolicySet(address(otherToken), true, 1, 2);
        vm.expectEmit(address(account));
        emit AgentAccount.PolicySet(ETH, false, 0, 0);
        account.setPolicies(policies);
        vm.stopPrank();

        assertTrue(account.isAllowedRecipient(ETH, bob));
        assertTrue(account.isAllowedRecipient(address(otherToken), stranger));
        assertFalse(account.isAllowedRecipient(address(usdc), alice));
        assertTrue(account.isAllowedRecipient(address(usdc), bob));
        assertEq(account.policy(address(otherToken)).maxPerWindow, 2);
        assertFalse(account.policy(ETH).allowed);
        assertEq(account.policy(address(usdc)).maxPerPayment, PER_PAYMENT);
    }

    function testFuzz_I2_tokenNotAllowed(address token) public {
        vm.assume(token != address(usdc) && token != ETH);
        AgentAccount.PaymentIntent memory intent = _intentFor(account, token, alice, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.TokenNotAllowed.selector);
        account.pay(intent, sig);

        // The owner's approval does not bypass the token check (D3).
        sig = _sign(account, ownerPk, intent);
        vm.expectRevert(AgentAccount.TokenNotAllowed.selector);
        account.payWithApproval(intent, sig);
    }

    function test_I2_removedRecipient() public {
        vm.prank(owner);
        account.setRecipients(_recipient(address(usdc), alice, false));
        AgentAccount.PaymentIntent memory intent = _intent(alice, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.RecipientNotAllowed.selector);
        account.pay(intent, sig);
    }

    /* ------------------------------- I3: owner only ------------------------------- */

    function testFuzz_I3_onlyOwner(address caller) public {
        vm.assume(caller != owner);
        vm.startPrank(caller);
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.setPolicies(_policy(address(usdc), AgentAccount.Policy(true, type(uint128).max, type(uint128).max)));
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.addSessionKey(caller, type(uint256).max);
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.revokeSessionKey(sessionKey);
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.setRecipients(_recipient(ETH, caller, true));
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.setRecipients(_recipient(address(usdc), alice, false));
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.withdraw(address(usdc), caller, 1);
        vm.expectRevert(AgentAccount.NotOwner.selector);
        account.withdraw(ETH, caller, 1);
        vm.stopPrank();
    }

    /* ------------------------------- I6: session keys ------------------------------- */

    function test_I6_revokedKeyCannotSpend() public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent); // signed before revoke
        vm.prank(owner);
        account.revokeSessionKey(sessionKey);
        assertEq(account.sessionKeyExpiry(sessionKey), 0);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.pay(intent, sig);
    }

    function testFuzz_I6_expiredKeyCannotSpend(uint256 late) public {
        uint256 expiry = account.sessionKeyExpiry(sessionKey);
        // Expiry is inclusive: the key still pays at exactly `expiry`.
        vm.warp(expiry);
        AgentAccount.PaymentIntent memory atExpiry = _intent(alice, 1e6);
        account.pay(atExpiry, _sign(account, sessionPk, atExpiry));

        vm.warp(bound(late, expiry + 1, expiry + 3650 days));
        AgentAccount.PaymentIntent memory intent = _intent(alice, 1e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.pay(intent, sig);
    }

    function testFuzz_I6_unknownKeyCannotSpend(uint256 pk) public {
        pk = bound(pk, 1, SECP256K1_ORDER - 1);
        vm.assume(pk != sessionPk);
        AgentAccount.PaymentIntent memory intent = _intent(alice, 1e6);
        bytes memory sig = _sign(account, pk, intent);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.pay(intent, sig);
    }

    /* ------------------------------- I7: one approval, one payment ------------------------------- */

    /// @dev An approval signed for one intent does not pay any intent with a changed field.
    function testFuzz_I7_alteredApprovalReverts(uint8 field, uint256 value) public {
        AgentAccount.PaymentIntent memory signed = _intent(alice, 500e6);
        bytes memory sig = _sign(account, ownerPk, signed);
        AgentAccount.PaymentIntent memory sent = signed;

        field = field % 6;
        if (field == 0) {
            sent.amount = value == signed.amount ? value + 1 : value;
        } else if (field == 1) {
            sent.recipient = address(uint160(signed.recipient) ^ uint160(bound(value, 1, type(uint160).max)));
        } else if (field == 2) {
            sent.token = address(otherToken);
        } else if (field == 3) {
            sent.deadline = value == signed.deadline ? value + 1 : value;
        } else if (field == 4) {
            sent.requestId = bytes32(uint256(signed.requestId) ^ bound(value, 1, type(uint256).max));
        } else {
            sent.account = address(uint160(signed.account) ^ uint160(bound(value, 1, type(uint160).max)));
        }

        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.payWithApproval(sent, sig);
    }

    function test_I7_replayReverts() public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 500e6);
        bytes memory sig = _sign(account, ownerPk, intent);
        account.payWithApproval(intent, sig);
        vm.expectRevert(AgentAccount.AlreadyUsed.selector);
        account.payWithApproval(intent, sig);
    }

    /// @dev A requestId paid by the session key cannot be paid again through an approval, and vice versa.
    function test_I7_requestIdSharedAcrossPaths() public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 1e6);
        account.pay(intent, _sign(account, sessionPk, intent));
        bytes memory ownerSig = _sign(account, ownerPk, intent);
        vm.expectRevert(AgentAccount.AlreadyUsed.selector);
        account.payWithApproval(intent, ownerSig);
    }

    function testFuzz_I7_expiredApprovalReverts(uint256 late) public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 500e6);
        bytes memory sig = _sign(account, ownerPk, intent);
        // Deadline is inclusive: an approval with the same deadline still pays at exactly that time.
        AgentAccount.PaymentIntent memory atDeadline = _intent(alice, 500e6);
        vm.warp(atDeadline.deadline);
        account.payWithApproval(atDeadline, _sign(account, ownerPk, atDeadline));

        vm.warp(bound(late, intent.deadline + 1, intent.deadline + 3650 days));
        vm.expectRevert(AgentAccount.Expired.selector);
        account.payWithApproval(intent, sig);
    }

    function test_I7_crossAccountReplayReverts() public {
        // Same owner and agent, next nonce (D15).
        AgentAccount other = AgentAccount(payable(factory.deploy(owner, bytes32("agent-1"), 1)));
        usdc.mint(address(other), FUNDING);
        vm.prank(owner);
        other.setPolicies(_policy(address(usdc), AgentAccount.Policy(true, PER_PAYMENT, PER_WINDOW)));

        AgentAccount.PaymentIntent memory intent = _intent(alice, 500e6);
        bytes memory sig = _sign(account, ownerPk, intent);
        // Same owner, other account: the domain differs, so the signature is invalid there.
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        other.payWithApproval(intent, sig);
        // Rewriting `account` to the other account changes the digest as well.
        intent.account = address(other);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        other.payWithApproval(intent, sig);
    }

    function testFuzz_I7_crossChainReplayReverts(uint64 chainId) public {
        vm.assume(chainId != block.chainid);
        AgentAccount.PaymentIntent memory intent = _intent(alice, 500e6);
        bytes memory sig = _sign(account, ownerPk, intent);
        vm.chainId(chainId);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.payWithApproval(intent, sig);
    }

    function test_I7_sessionSigIsNotAnApproval() public {
        AgentAccount.PaymentIntent memory intent = _intent(alice, 500e6);
        bytes memory sig = _sign(account, sessionPk, intent);
        vm.expectRevert(AgentAccount.InvalidSignature.selector);
        account.payWithApproval(intent, sig);
    }

    /* ------------------------------- helpers ------------------------------- */

    function _reentrant() internal returns (ReentrantRecipient r) {
        r = new ReentrantRecipient();
        vm.prank(owner);
        account.setRecipients(_recipient(ETH, address(r), true));
    }

    function _assertCallbackReverted(ReentrantRecipient r, bytes4 selector) internal view {
        assertTrue(r.reentered());
        assertFalse(r.callbackOk());
        assertEq(bytes4(r.callbackRet()), selector);
    }

    /// @dev Pays `total` to alice with session-key payments of at most PER_PAYMENT each.
    function _payFull(uint256 total) internal {
        while (total > 0) {
            uint256 amount = total < PER_PAYMENT ? total : PER_PAYMENT;
            AgentAccount.PaymentIntent memory intent = _intent(alice, amount);
            account.pay(intent, _sign(account, sessionPk, intent));
            total -= amount;
        }
    }
}
