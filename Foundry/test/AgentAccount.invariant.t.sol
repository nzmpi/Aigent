// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {AgentAccount} from "../src/AgentAccount.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {AccountFixture} from "./utils/AccountFixture.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Plays a compromised backend: holds the session keys, signs anything, replays, calls owner
/// functions from other addresses, and moves time. The owner only ever revokes key 2.
contract Handler is Test {
    AgentAccount internal immutable account;
    MockUSDC internal immutable usdc;
    MockUSDC internal immutable otherToken;
    address internal immutable owner;
    uint256 internal immutable sessionPk;
    uint256 internal immutable sessionPk2;
    address[3] internal recipients;

    mapping(uint256 window => uint256) public outInWindow;
    uint256[] public windows;
    uint256 public maxSinglePayment;
    uint256 public totalOut;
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
        recipients = recipients_;
    }

    function pay(uint256 amount, uint8 recipientSeed, uint8 keySeed, bool useOtherToken) external {
        uint256 pk = keySeed % 3 == 0 ? sessionPk : keySeed % 3 == 1 ? sessionPk2 : uint256(keySeed) + 1000;
        AgentAccount.PaymentIntent memory intent = AgentAccount.PaymentIntent({
            account: address(account),
            token: useOtherToken ? address(otherToken) : address(usdc),
            recipient: recipients[recipientSeed % 3],
            amount: bound(amount, 1, 150e6),
            requestId: keccak256(abi.encode("inv", nonce++)),
            deadline: block.timestamp + 1 hours
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, account.hashIntent(intent));
        bytes memory sig = abi.encodePacked(r, s, v);

        uint256 before = usdc.balanceOf(address(account));
        try account.pay(intent, sig) {
            uint256 out = before - usdc.balanceOf(address(account));
            uint256 window = block.timestamp / 1 days;
            if (outInWindow[window] == 0) windows.push(window);
            outInWindow[window] += out;
            totalOut += out;
            if (out > maxSinglePayment) maxSinglePayment = out;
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
        which = which % 6;
        bool ok;
        if (which == 0) {
            (ok,) = address(account)
                .call(
                    abi.encodeCall(
                        AgentAccount.setPolicy,
                        (address(usdc), AgentAccount.Policy(true, type(uint128).max, type(uint128).max))
                    )
                );
        } else if (which == 1) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.addSessionKey, (caller, type(uint256).max)));
        } else if (which == 2) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.revokeSessionKey, (vm.addr(sessionPk))));
        } else if (which == 3) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.addRecipient, (caller)));
        } else if (which == 4) {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.removeRecipient, (recipients[0])));
        } else {
            (ok,) = address(account).call(abi.encodeCall(AgentAccount.withdraw, (address(usdc), caller, 1)));
        }
        vm.stopPrank();
        if (ok) ownerCallSuccesses++;
    }

    function windowCount() external view returns (uint256) {
        return windows.length;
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
        targetContract(address(handler));
    }

    /// I1: no payment above the per-payment cap; no window above the window cap.
    function invariant_I1_caps() public view {
        assertLe(handler.maxSinglePayment(), PER_PAYMENT);
        for (uint256 i; i < handler.windowCount(); ++i) {
            assertLe(handler.outInWindow(handler.windows(i)), PER_WINDOW);
        }
        assertEq(usdc.balanceOf(address(account)), FUNDING - handler.totalOut());
    }

    /// I2: nothing reaches a non-allowed recipient, and a non-allowed token never moves.
    function invariant_I2_allowlists() public view {
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(otherToken.balanceOf(address(account)), FUNDING);
    }

    /// I3: no one but the owner changes policy, keys or allowlist, or withdraws.
    function invariant_I3_ownerOnly() public view {
        assertEq(handler.ownerCallSuccesses(), 0);
        AgentAccount.Policy memory p = account.policy(address(usdc));
        assertTrue(p.allowed);
        assertEq(p.maxPerPayment, PER_PAYMENT);
        assertEq(p.maxPerWindow, PER_WINDOW);
        assertFalse(account.policy(address(otherToken)).allowed);
        assertEq(account.sessionKeyExpiry(sessionKey), sessionExpiry);
        assertTrue(account.isAllowedRecipient(alice) && account.isAllowedRecipient(bob));
        assertFalse(account.isAllowedRecipient(stranger));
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
