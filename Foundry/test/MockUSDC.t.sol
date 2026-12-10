// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {MockUSDC} from "../src/MockUSDC.sol";
import {Test} from "forge-std/Test.sol";

contract MockUSDCTest is Test {
    MockUSDC internal usdc = new MockUSDC();
    address internal from;
    uint256 internal fromPk;
    address internal to = makeAddr("to");

    function setUp() public {
        vm.warp(1_800_000_000);
        (from, fromPk) = makeAddrAndKey("from");
        usdc.mint(from, 100e6);
    }

    function test_metadata() public view {
        assertEq(usdc.decimals(), 6);
        assertEq(usdc.name(), "USD Coin");
        assertEq(usdc.symbol(), "USDC");
        // Like real USDC, no implicit Permit2 allowance.
        assertEq(usdc.allowance(from, 0x000000000022D473030F116dDEE9F6B43aC78BA3), 0);
    }

    /// @dev Pins the EIP-712 domain clients (x402) must use: "USD Coin", version "2".
    function test_domainSeparator() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("USD Coin"),
                keccak256("2"),
                block.chainid,
                address(usdc)
            )
        );
        assertEq(usdc.DOMAIN_SEPARATOR(), expected);
    }

    function test_transferWithAuthorization() public {
        (uint8 v, bytes32 r, bytes32 s) = _sign(fromPk, to, 10e6, 0, block.timestamp + 1, "n1");
        vm.expectEmit(address(usdc));
        emit MockUSDC.AuthorizationUsed(from, "n1");
        usdc.transferWithAuthorization(from, to, 10e6, 0, block.timestamp + 1, "n1", v, r, s);

        assertEq(usdc.balanceOf(to), 10e6);
        assertTrue(usdc.authorizationState(from, "n1"));

        vm.expectRevert(MockUSDC.AuthorizationUsedOrCanceled.selector);
        usdc.transferWithAuthorization(from, to, 10e6, 0, block.timestamp + 1, "n1", v, r, s);
    }

    function test_validityWindow() public {
        uint256 t = block.timestamp;
        (uint8 v, bytes32 r, bytes32 s) = _sign(fromPk, to, 1, t, t + 10, "n");
        vm.expectRevert(MockUSDC.AuthorizationNotYetValid.selector);
        usdc.transferWithAuthorization(from, to, 1, t, t + 10, "n", v, r, s);

        vm.warp(t + 10);
        vm.expectRevert(MockUSDC.AuthorizationExpired.selector);
        usdc.transferWithAuthorization(from, to, 1, t, t + 10, "n", v, r, s);
    }

    function testFuzz_wrongSignerOrAlteredValue(uint256 pk, uint256 value) public {
        pk = bound(pk, 1, SECP256K1_ORDER - 1);
        value = bound(value, 1, 100e6);
        (uint8 v, bytes32 r, bytes32 s) = _sign(pk, to, value, 0, block.timestamp + 1, "n");
        // Wrong signer, or right signer but a different value than signed.
        uint256 sent = pk == fromPk ? value - 1 : value;
        vm.expectRevert(MockUSDC.InvalidSignature.selector);
        usdc.transferWithAuthorization(from, to, sent, 0, block.timestamp + 1, "n", v, r, s);
    }

    function _sign(uint256 pk, address to_, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce)
        internal
        view
        returns (uint8, bytes32, bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(usdc.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to_, value, validAfter, validBefore, nonce)
        );
        return vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash)));
    }
}
