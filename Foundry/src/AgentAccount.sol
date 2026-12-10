// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/**
 * @title AgentAccount
 * @author https://github.com/nzmpi
 * @notice One immutable account per AI agent. It holds the agent's budget and checks every payment
 * against the owner's policy onchain, so the limits hold even if the backend is compromised.
 * @dev Not upgradeable. The owner is fixed at deploy time.
 *
 * Two ways to pay, both over the same EIP-712 `PaymentIntent`:
 * - `pay`: signed by an unexpired session key. Token and recipient must be allowlisted, and the
 *   amount must fit the per-payment cap and the cap of the current window.
 * - `payWithApproval`: signed by the owner (EOA or ERC-1271). Skips caps and the recipient
 *   allowlist and does not count toward the window; the token must still be allowed.
 *
 * The domain binds chainId and verifyingContract = this account, and `requestId` is a one-time
 * nonce, so a signature pays exactly one intent, once, on one chain and one account.
 *
 * Known weakness of the fixed window (`windowIndex = block.timestamp / 1 days`): spending resets at
 * each UTC day boundary, so a session key can spend up to 2x `maxPerWindow` within a short span
 * around a boundary (the full cap just before it, the full cap again just after). Chosen because it
 * costs one storage slot per token; a rolling window would close the gap.
 */
contract AgentAccount is EIP712 {
    using SafeTransferLib for address;

    struct PaymentIntent {
        address account;
        address token;
        address recipient;
        uint256 amount;
        bytes32 requestId;
        uint256 deadline;
    }

    /// @notice Per-token policy. A token with `allowed == false` cannot be paid at all.
    struct Policy {
        bool allowed;
        uint128 maxPerPayment;
        uint128 maxPerWindow;
    }

    /// @dev Session-key spend of one token in window `windowIndex`.
    struct WindowSpend {
        uint64 windowIndex;
        uint192 spent;
    }

    bytes32 public constant PAYMENT_INTENT_TYPEHASH = keccak256(
        "PaymentIntent(address account,address token,address recipient,uint256 amount,bytes32 requestId,uint256 deadline)"
    );
    uint256 public constant WINDOW = 1 days;

    address public immutable owner;

    mapping(address token => Policy) internal _policies;
    mapping(address token => WindowSpend) internal _windowSpend;
    /// @notice Session key => last valid timestamp (inclusive). 0 means not a session key.
    mapping(address key => uint256) public sessionKeyExpiry;
    mapping(address recipient => bool) public isAllowedRecipient;
    /// @notice requestId => already paid. Doubles as the unordered nonce.
    mapping(bytes32 requestId => bool) public used;

    event Paid(
        bytes32 indexed requestId, address indexed token, address indexed recipient, uint256 amount, bool approved
    );
    event PolicySet(address indexed token, bool allowed, uint128 maxPerPayment, uint128 maxPerWindow);
    event SessionKeyAdded(address indexed key, uint256 expiry);
    event SessionKeyRevoked(address indexed key);
    event RecipientAdded(address indexed recipient);
    event RecipientRemoved(address indexed recipient);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error ZeroAddress();
    error WrongAccount();
    error Expired();
    error AlreadyUsed();
    error InvalidSignature();
    error TokenNotAllowed();
    error RecipientNotAllowed();
    error OverPaymentCap();
    error OverWindowCap();

    modifier onlyOwner() {
        require(msg.sender == owner, NotOwner());
        _;
    }

    constructor(address owner_) EIP712("AgentAccount", "1") {
        require(owner_ != address(0), ZeroAddress());
        owner = owner_;
    }

    /* ---------------------------------- payments ---------------------------------- */

    /// @notice Pays an intent signed by a valid session key, within policy and caps.
    function pay(PaymentIntent calldata intent, bytes calldata sessionSig) external {
        (address key,,) = ECDSA.tryRecoverCalldata(hashIntent(intent), sessionSig);
        // Unknown, revoked and failed-recovery (address(0)) keys all have expiry 0.
        require(block.timestamp <= sessionKeyExpiry[key], InvalidSignature());
        require(isAllowedRecipient[intent.recipient], RecipientNotAllowed());

        Policy memory p = _checkIntent(intent);
        require(intent.amount <= p.maxPerPayment, OverPaymentCap());

        uint256 spent = spentInWindow(intent.token) + intent.amount;
        require(spent <= p.maxPerWindow, OverWindowCap());
        // spent <= maxPerWindow (uint128), so the cast cannot truncate.
        _windowSpend[intent.token] = WindowSpend(uint64(block.timestamp / WINDOW), uint192(spent));

        _pay(intent, false);
    }

    /// @notice Pays an intent the owner signed. Skips caps and the recipient allowlist.
    function payWithApproval(PaymentIntent calldata intent, bytes calldata ownerSig) external {
        require(SignatureChecker.isValidSignatureNowCalldata(owner, hashIntent(intent), ownerSig), InvalidSignature());
        _checkIntent(intent);
        _pay(intent, true);
    }

    /* -------------------------------- owner actions -------------------------------- */

    function setPolicy(address token, Policy calldata newPolicy) external onlyOwner {
        _policies[token] = newPolicy;
        emit PolicySet(token, newPolicy.allowed, newPolicy.maxPerPayment, newPolicy.maxPerWindow);
    }

    /// @param expiry Last timestamp (inclusive) at which the key may sign. Re-adding updates it.
    function addSessionKey(address key, uint256 expiry) external onlyOwner {
        require(key != address(0), ZeroAddress());
        sessionKeyExpiry[key] = expiry;
        emit SessionKeyAdded(key, expiry);
    }

    function revokeSessionKey(address key) external onlyOwner {
        delete sessionKeyExpiry[key];
        emit SessionKeyRevoked(key);
    }

    function addRecipient(address recipient) external onlyOwner {
        isAllowedRecipient[recipient] = true;
        emit RecipientAdded(recipient);
    }

    function removeRecipient(address recipient) external onlyOwner {
        delete isAllowedRecipient[recipient];
        emit RecipientRemoved(recipient);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        token.safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    /* ------------------------------------ views ------------------------------------ */

    /// @notice EIP-712 digest that the session key or the owner signs.
    function hashIntent(PaymentIntent calldata intent) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(PAYMENT_INTENT_TYPEHASH, intent)));
    }

    function policy(address token) external view returns (Policy memory) {
        return _policies[token];
    }

    /// @notice Amount of `token` paid by session keys in the current window.
    function spentInWindow(address token) public view returns (uint256) {
        WindowSpend memory w = _windowSpend[token];
        return w.windowIndex == block.timestamp / WINDOW ? w.spent : 0;
    }

    /// @notice Timestamp at which the current window ends and spending resets.
    function windowResetAt() external view returns (uint256) {
        return (block.timestamp / WINDOW + 1) * WINDOW;
    }

    /* ---------------------------------- internal ---------------------------------- */

    /// @dev Checks shared by both pay paths. Returns the token policy.
    function _checkIntent(PaymentIntent calldata intent) internal view returns (Policy memory p) {
        require(intent.account == address(this), WrongAccount());
        require(block.timestamp <= intent.deadline, Expired());
        require(!used[intent.requestId], AlreadyUsed());
        p = _policies[intent.token];
        require(p.allowed, TokenNotAllowed());
    }

    function _pay(PaymentIntent calldata intent, bool approved) internal {
        used[intent.requestId] = true;
        intent.token.safeTransfer(intent.recipient, intent.amount);
        emit Paid(intent.requestId, intent.token, intent.recipient, intent.amount, approved);
    }
}
