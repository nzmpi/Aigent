# Aigent dashboard: handoff spec (approved 2026-12-10)

Design: https://claude.ai/artifact/2do6nNbVh75SWnxvdbk4SS (private to the owner)
Artboards: Approvals (Main), Agents, Payments, States. Source files stay in the design project (reference only, not code to copy).
Stack: React + Vite + Tailwind 4 (per PLAN.md). Dark theme only. Sample data in the design is made up.

## Tokens
- Colours: bg #0c0d10 · surface/card #15171c · raised/hover #1c1f26 (row hover #1a1d23) · line #23262e · control line #2a2e37 · strong line #3a3f4b · ink #f2f3f5 · muted #9aa1ad · input bg #0c0d10
- Semantic (fg on bg): info #9cc8ff on #14223a · warn #f5b84a on #2a2110 · danger #ff8a8a on #2a1517 · ok #4ade80 on #0f2a1a · neutral #9aa1ad on #1c1f26 · solid danger button #e5484d, white text
- Agent avatar colours: #9cc8ff, #f5b84a, #c4b5fd, #6b7280 (dark text #0c0d10)
- Type: Geist 400/500/600/700, Geist Mono 400/500 (addresses, hashes, the agent's purpose text). Body 14px/1.5. h1 28px/700, tracking -0.02em. Hero amount clamp(36px, 9vw, 48px)/700, tracking -0.03em. Agent balance 26px. Labels 12-13px. Tabular numbers on every amount and time.
- Radius: card 20px · row/list item 16px · button, input, banner 12px · chip 999px
- Spacing: page max-width 1240px, padding 28px 24px 48px; card padding 24-28px; layout gap 20px; list gap 8px
- Motion: 160ms ease on background/border, button press scale(.98), meter width 400ms, countdown ring dashoffset 1s linear. Skeleton pulse 1.4s. All motion off under prefers-reduced-motion.
- Buttons: primary = white bg, dark text · ghost = #1c1f26 + #2a2e37 border · danger = transparent + #5a2a2e border, #ff8a8a text. Height 44px (36px for compact in-panel buttons).

## Layout and breakpoints
- Header: sticky, blurred bg rgba(12,13,16,.8). Logo, nav (Approvals with count badge, Agents, Payments), right side: chain chip (Anvil with green dot) and wallet chip (dot + short address). The header wraps on narrow screens.
- Approvals: flex-wrap row. Queue 280-340px, detail card flex 999 1 520px. Below about 860px the queue stacks above the detail.
- Agents: card grid repeat(auto-fill, minmax(240px, 1fr)) plus side panel 300-420px. The panel stacks below on narrow screens.
- Payments: one grid row per payment, columns 90px 1.2fr 1fr 1.4fr 1.4fr 1.2fr, min-width 820px, inside a horizontal-scroll card.
- Checked at 1280px and 390px: no horizontal page scroll. Inputs need width 100% and min-width 0.

## Screens and states
### Approvals
- Queue item: avatar, agent, amount, time left (white; amber under 5 min; red under 2 min; grey "Expired" at 0). The selected item has the raised bg and the strong line.
- Detail card:
  - Agent name, then the amount + USDC.
  - One reason chip: "{n}× per-tx cap", "Over daily limit", "New recipient" or "AI flag".
  - Countdown ring, 76px.
  - Rows:
    - To: short address, label, "New recipient" chip when the recipient is not on the allowlist.
    - Balance: before → after.
    - AI check: Suspicious (danger) or Consistent (info) chip, plus a short reason.
  - Dashed box "Untrusted · agent's words": purpose in mono, plain text only (pre-wrap, no links, no markdown, no HTML).
  - "Details" toggle: full recipient, why approval is needed, request id.
- Action area states:
  - Idle: [Approve in wallet] [Reject] and the line "Check amount and recipient in your wallet."
  - Signing: spinner "Waiting for wallet…".
  - Signed: ok banner "Approved · queued", link to Payments.
  - Wallet refused: danger banner "Wallet refused. Nothing sent." + Retry.
  - Confirm reject: "Reject {amount} USDC?" [Cancel] [Reject (solid danger)].
  - Rejected: neutral "Rejected."
  - Expired: both buttons disabled, primary reads "Expired".
- Wallet states, shown as a warn banner at the top plus button rules:
  - Owner: normal.
  - Disconnected: "Connect the owner wallet to approve". The primary button reads "Connect wallet". Reject stays enabled.
  - Not owner: "This wallet is not the owner". Approve is disabled.
  - Wrong chain: "Switch wallet to Anvil". Approve is disabled.
- Approve calls eth_signTypedData_v4 on the injected wallet with the intent built from the request (D2). The wallet's own decoded values are what the owner trusts; the page adds no claim about them. The backend verifies the signature and queues payWithApproval. A bad-signature response shows "Signature rejected. Nothing sent."

### Agents
- Card: avatar, name, session-key chip (ok = days left, warn = under 24h, neutral = "Revoked"), balance, "Today {spent} / {cap}", "{per}/tx", meter (info colour; warn colour at 80% or more). Clicking selects the agent for the side panel (aria-pressed).
- Panel:
  - Name and address.
  - "Per tx" and "Per 24h" inputs, "Resets in Xh Ym" (block-time window, D5).
  - Save in wallet → Pending (tx hash) → Saved.
  - Allowlist rows with × remove; "Empty: all payments need approval" when there are none; address input + Add.
  - Session key: short address · "expires in X" / "revoked", Revoke → inline "Revoke key?" [Cancel] [Revoke].
  - Footer line: "Changes are owner transactions."
  - Allowlist add/remove and revoke each send one owner tx. Exact contract functions come from M1.
  - Wallet refused or tx reverted: danger banner "Not saved. Nothing changed." + Retry, inputs keep their values.

### Payments
- Filters (aria-pressed): All · Active (received, queued, awaiting_approval, submitted, included) · Confirmed · Closed (rejected, expired, failed). Search matches agent, address, label and tx hash.
- Status chips: Received (neutral) · Queued, Submitted, Included (info) · Needs approval (warn) · Confirmed (ok) · Rejected, Failed (danger) · Expired (neutral). Each chip has a dot and the word, so status never relies on colour alone.
- Status note: confirmations "1/3" (CONFIRMATIONS, D14), time left for approval, short reason (reverted, key revoked).
- Tx column: short hash (info colour) or "—". "No matches" + Clear filters. Footer "{n} of {total}" with ‹ › page buttons.

### Global states (States artboard)
- Empty queue: "All clear" + link to Payments.
- Loading: skeleton rows the same shape as queue items, aria-busy.
- Backend offline: "Backend offline" + Retry. Keep it separate from empty.
- No injected wallet: "Install a browser wallet", Connect disabled. Read-only views still work.
- Toast: bottom right, "Confirmed · {amount} USDC", ok icon, dismiss ×, status role, about 6 s. Only for payments the owner acted on. Errors stay inline.

## Accessibility
- Real buttons, links and labelled inputs (visually hidden labels where none show). aria-label on icon-only buttons (×, ‹, ›, wallet chip).
- Focus ring: 2px #9cc8ff, offset 2px, on every control. Tab order follows reading order. Esc cancels the inline confirm steps.
- Roles:
  - Countdown: role=timer with an aria-label of the time left. Do not announce every second.
  - Meter: role=meter with value, min and max.
  - Banners and errors: role=alert. Progress and success: role=status. Confirm steps: role=alertdialog.
  - Queue selection: aria-current. Filter and agent toggles: aria-pressed.
- Targets are at least 44px, except compact in-panel buttons at 36px and icon buttons at 32px. Raise those to 44px if needed for WCAG 2.5.5.
- Contrast was judged by eye, not measured. Verify AA with a tool (muted #9aa1ad on #15171c, chip colours) during the build.
- The untrusted purpose and every agent-supplied string are rendered as text only (React text nodes, never dangerouslySetInnerHTML).
