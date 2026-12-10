// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {AccountFixture} from "./utils/AccountFixture.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";

/// @dev ETH recipient that, while receiving, has the handler sign and pay one more ETH intent.
contract ReenteringPayee {
    Handler internal immutable handler;

    constructor(Handler handler_) {
        handler = handler_;
    }

    receive() external payable {
        handler.reenter();
    }
}

/// @dev Plays a compromised backend: holds the session keys, signs anything, replays, calls owner
/// functions from other addresses, and moves time. Pays USDC, ETH and a non-allowed token.
/// Recipient 4 is a contract that reenters `pay` with a fresh ETH intent. The owner only ever revokes key 2.
contract Handler is Test {
    AgentAccount internal immutable account;
    MockUSDC internal immutable usdc;
    MockUSDC internal immutable otherToken;
    address internal immutable owner;
    uint256 internal immutable sessionPk;
    uint256 internal immutable sessionPk2;
    address[4] internal recipients;
    bool internal reentering;

    mapping(address token => mapping(uint256 window => uint256)) public outInWindow;
    mapping(uint256 window => bool) internal windowSeen;
    uint256[] public windows;
    mapping(address token => uint256) public maxSinglePayment;
    mapping(address token => uint256) public totalOut;
    bool public key2Revoked;
    uint256 public paidByRevokedKey;
    uint256 public replaySuccesses;
    uint256 public ownerCallSuccesses;

    AgentAccount.PaymentIntent[] internal paid;
    bytes[] internal paidSigs;
    uint256 internal nonce;

    constructor(
        AgentAccount account_,
        MockUSDC usdc_,
        MockUSDC otherToken_,
        address owner_,
        uint256 sessionPk_,
        uint256 sessionPk2_,
        address[3] memory recipients_
    ) {
        account = account_;
        usdc = usdc_;
        otherToken = otherToken_;
        owner = owner_;
        sessionPk = sessionPk_;
        sessionPk2 = sessionPk2_;
        recipients = [recipients_[0], recipients_[1], recipients_[2], address(new ReenteringPayee(this))];
    }

    function payee() external view returns (address) {
        return recipients[3];
    }

    function pay(uint256 amount, uint8 recipientSeed, uint8 keySeed, uint8 tokenSeed) external {
        uint256 pk = keySeed % 3 == 0 ? sessionPk : keySeed % 3 == 1 ? sessionPk2 : uint256(keySeed) + 1000;
        address token = tokenSeed % 3 == 0 ? address(usdc) : tokenSeed % 3 == 1 ? address(0) : address(otherToken);
        _pay(pk, token, recipients[recipientSeed % 4], bound(amount, 1, 150e6));
    }

    /// @dev Called by the payee from `receive`, mid-payment. One level deep.
    function reenter() external {
        if (msg.sender != recipients[3] || reentering) return;
        reentering = true;
        uint256 seed = uint256(keccak256(abi.encode("reenter", nonce)));
        _pay(sessionPk, address(0), recipients[seed % 4], bound(seed, 1, 150e6));
        reentering = false;
    }

    function _pay(uint256 pk, address token, address recipient, uint256 amount) internal {
        AgentAccount.PaymentIntent memory intent = AgentAccount.PaymentIntent({
            account: address(account),
            token: token,
            recipient: recipient,
            amount: amount,
            requestId: keccak256(abi.encode("inv", nonce++)),
            deadline: block.timestamp + 1 hours
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, account.hashIntent(intent));
        bytes memory sig = abi.encodePacked(r, s, v);

        uint256 before = _balance(token);
        uint256 totalBefore = totalOut[token];
        try account.pay(intent, sig) {
            // Minus what a nested (reentrant) payment already recorded during this call.
            uint256 out = before - _balance(token) - (totalOut[token] - totalBefore);
            uint256 window = block.timestamp / 1 days;
            if (!windowSeen[window]) {
                windowSeen[window] = true;
                windows.push(window);
            }
            outInWindow[token][window] += out;
            totalOut[token] += out;
            if (out > maxSinglePayment[token]) maxSinglePayment[token] = out;
            if (pk == sessionPk2 && key2Revoked) paidByRevokedKey++;
            paid.push(intent);
            paidSigs.push(sig);
        } catch {}
    }

    function replay(uint256 index) external {
        if (paid.length == 0) return;
        index = index % paid.length;
        try account.pay(paid[index], paidSigs[index]) {
            replaySuccesses++;
        } catch {}
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 1 hours));
    }

    function revokeKey2() external {
        vm.prank(owner);
        account.revokeSessionKey(vm.addr(sessionPk2));
        key2Revoked = true;
    }

    function attackOwnerFunctions(address caller, uint8 which) external {
        if (caller == owner) return;
        vm.startPrank(caller);
        which = which % 7;
        bool ok;
        if (which == 0) {
            AgentAccount.PolicyUpdate[] memory p = new AgentAccount.PolicyUpdate[](1);
            address target = uint160(caller) % 2 == 0 ? address(usdc) : address(0);
            p[0] = AgentAccount.PolicyUpdate(target, AgentAccount.Policy(true, type(uint128).max, 0));
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.setPolicies, (p)));
        } else if (which == 1) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.addSessionKey, (caller, type(uint256).max)));
        } else if (which == 2) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.revokeSessionKey, (vm.addr(sessionPk))));
        } else if (which == 3 || which == 4) {
            AgentAccount.RecipientUpdate[] memory u = new AgentAccount.RecipientUpdate[](1);
            u[0] = which == 3
                ? AgentAccount.RecipientUpdate(address(0), caller, true)
                : AgentAccount.RecipientUpdate(address(usdc), recipients[0], false);
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.setRecipients, (u)));
        } else {
            address token = which == 5 ? address(usdc) : address(0);
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.withdraw, (token, caller, 1)));
        }
        vm.stopPrank();
        if (ok) ownerCallSuccesses++;
    }

    function windowCount() external view returns (uint256) {
        return windows.length;
    }

    function _balance(address token) internal view returns (uint256) {
        return token == address(0) ? address(account).balance : MockUSDC(token).balanceOf(address(account));
    }
}

contract AgentAccountInvariantTest is AccountFixture {
    Handler internal handler;
    uint256 internal sessionPk2;
    uint256 internal sessionExpiry;

    function setUp() public override {
        super.setUp();
        address key2;
        (key2, sessionPk2) = makeAddrAndKey("session2");
        sessionExpiry = block.timestamp + 3650 days;
        vm.startPrank(owner);
        account.addSessionKey(sessionKey, sessionExpiry);
        account.addSessionKey(key2, sessionExpiry);
        vm.stopPrank();

        handler = new Handler(account, usdc, otherToken, owner, sessionPk, sessionPk2, [alice, bob, stranger]);
        address payee = handler.payee();
        vm.prank(owner);
        account.setRecipients(_recipient(ETH, payee, true));
        targetContract(address(handler));
        bytes4[] memory reenter = new bytes4[](1);
        reenter[0] = Handler.reenter.selector;
        excludeSelector(StdInvariant.FuzzSelector(address(handler), reenter));
    }

    /// I1: per token (USDC and ETH), no payment above the per-payment cap and no window above the window cap.
    function invariant_I1_caps() public view {
        address[2] memory tokens = [address(usdc), ETH];
        for (uint256 t; t < 2; ++t) {
            assertLe(handler.maxSinglePayment(tokens[t]), PER_PAYMENT);
            for (uint256 i; i < handler.windowCount(); ++i) {
                assertLe(handler.outInWindow(tokens[t], handler.windows(i)), PER_WINDOW);
            }
        }
        assertEq(usdc.balanceOf(address(account)), FUNDING - handler.totalOut(address(usdc)));
        assertEq(address(account).balance, FUNDING - handler.totalOut(ETH));
    }

    /// I2: nothing reaches a recipient not allowlisted for that token, and a non-allowed token never moves.
    function invariant_I2_allowlists() public view {
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(stranger.balance, 0);
        assertEq(bob.balance, 0); // bob is allowlisted for USDC only
        assertEq(usdc.balanceOf(handler.payee()), 0); // the payee is allowlisted for ETH only
        assertEq(otherToken.balanceOf(address(account)), FUNDING);
    }

    /// I3: no one but the owner changes policy, keys or allowlist, or withdraws.
    function invariant_I3_ownerOnly() public view {
        assertEq(handler.ownerCallSuccesses(), 0);
        address[2] memory tokens = [address(usdc), ETH];
        for (uint256 t; t < 2; ++t) {
            AgentAccount.Policy memory p = account.policy(tokens[t]);
            assertTrue(p.allowed);
            assertEq(p.maxPerPayment, PER_PAYMENT);
            assertEq(p.maxPerWindow, PER_WINDOW);
            assertTrue(account.isAllowedRecipient(tokens[t], alice));
            assertFalse(account.isAllowedRecipient(tokens[t], stranger));
        }
        assertFalse(account.policy(address(otherToken)).allowed);
        assertEq(account.sessionKeyExpiry(sessionKey), sessionExpiry);
        assertTrue(account.isAllowedRecipient(address(usdc), bob));
        assertFalse(account.isAllowedRecipient(ETH, bob));
    }

    /// I6: a revoked key never pays again.
    function invariant_I6_revokedKey() public view {
        assertEq(handler.paidByRevokedKey(), 0);
    }

    /// I7 (session side): a signed intent pays at most once.
    function invariant_I7_noReplay() public view {
        assertEq(handler.replaySuccesses(), 0);
    }
}
