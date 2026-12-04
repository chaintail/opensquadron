# S10 Proposal detail

Apps: web desktop, web 390, Android. Builders: WEB-06 (`apps/web/src/features/proposals/`, panel host, `apps/web/src/panels/venue/`), A-09 (`feature/proposals/`, `panel/venue/`). Reference: `reference.html`, screen S10.

## Design intent

1. The signer reads exactly what this proposal does, decoded on their own device, before they sign it.
2. First: the title as a sentence, the amount and the approvals; then the simulation tag and what changes in each balance.
3. The primary action is the dock's verb ("Approve", "Execute", or nothing when it is not your move); it opens the sign sheet S11.
4. Never offer a signature over something the device did not decode itself, and never hide a flag below the dock.
5. It should read like a flight strip unfolded: header, preflight, what changes, the venue, the instructions, the signers, then the dock.

## Numeric targets

| Element | Property | Desktop 1280 × 800 (detail column) | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Title | top edge, fraction of window height | ≤ 0.38 (under the S09 page head) | ≤ 0.16 | ≤ 0.16 | 0.01 | `type.title` |
| Title | lines | ≤ 3 | ≤ 3 | ≤ 3 | none | |
| Simulation verdict bar | top edge, fraction of window height | ≤ 0.62 | ≤ 0.48 | ≤ 0.52 | 0.01 | `space.4` above it |
| Dock | anchor | bottom of the detail column, `space.4` above the window bottom | bottom inset | bottom inset | 0 | `color.surface.overlay`, `elevation.lift` |
| Dock buttons | height | `layout.controlHeight` | `layout.controlHeight` | `layout.controlHeight` | 0 | |
| Dock buttons | gap | `space.2` | `space.2` | `space.2` | 0 | |
| Filled buttons in the dock | count | 1 | 1 | 1 | none | |
| Detail column | width | ≤ `layout.readingMax` | full | full | 2 | |
| Section gap | between sections | `space.6` | `space.5` | `space.5` | 2 | section header with ruler |
| Rows in a card | gap between rows | hairline plus `space.3` above and below | same | same | 2 | |
| Raw data | characters per line | ≤ 64 | wraps anywhere | wraps anywhere | none | `type.mono` |
| Endpoints line | lines | 2 explicit rows | 2 | 2 | none | `type.monoSmall` |
| Hit areas | copy and explorer buttons | ≥ 44 px | ≥ 44 px | ≥ 48 dp | 0 | `layout.touchTarget` |

## Must not change

- The tags, chips, formation glyph and acknowledgement gate of README.
- The panel order: venue, then intelligence (Cut 2), then "Why" (Cut 3). A panel not built is absent, never an empty card.
- The wording of decoded actions comes only from `packages/decode/src/words/wording.json`.

## Layout structure

Top to bottom in one column (desktop: the detail column beside the S09 list; phones: a pushed screen with a back bar):

1. **Back bar** (phones): back arrow, "#3" in `type.mono`, formation glyph on the trailing edge.
2. **Head**: meta row with an ink tag "#3", kind placard, vault placard ("Vault 0"), created time in `type.monoSmall`; title (wording title, e.g. "Open a short SOL-PERP position on Jupiter Perps"); amount line in `type.body` ("1.00 SOL short, $130.00 notional"; collateral is in the venue panel); proposer row: avatar and "Proposed by Desk wallet"; under it a row of permission chips read from chain ("Propose", "Vote", "Execute"; an agent shows "Propose" only, in `color.machine`); status tag and the time-lock chip.
3. **Verdict bar** (simulation): pass, review or stop wash; icon, one bold line, one caption line. Under it the tags: "Simulated as vault" or "Request simulated" and "Fill by keeper", or "Not simulated", or "Contradicted".
4. **Flags** (only when present): one row per `RiskFlag`, icon by severity, title, evidence in `type.caption`, and "On-chain" or "Policy" tag by `enforcement`.
5. **What changes** (balance changes from the simulation diffs): per account and asset, the signed change on the trailing edge, then "before → after" in `type.mono` and a thin gauge (before solid, difference hatched).
6. **Venue panel** (perp actions): market, side, size, collateral, limit price, expected fill, liquidation price, and an exposure bar "Net SOL exposure" before and after (two bars, after hatched). Provider chips on the expected fill and liquidation price.
7. **Instructions**, segmented "Decoded" and "Raw": one card per decoded action, numbered; decoded shows the wording lines; raw shows program id, accounts list (index, role, short key, copy) and data hex in a well.
8. **Approvals**: one row per voting member: dart, label, short key, "Approved 14:02", "Rejected 14:05", "Waiting on you" (blue), "Not yet". Time lock line: "60 s wait after the second approval".
9. **Read from**: two rows, each endpoint host in `type.monoSmall` and the slot, then "Accounts match" in pass colour or "Accounts differ" in stop colour. Explorer links: "Proposal on explorer", "Transaction on explorer".
10. **Dock** (sticky): content depends on state (see States). Under the buttons, one line naming the signing key and device: "Signs with Seed Vault, key 5Fq2…Wd8K".

Desktop: the dock is a floating card inside the detail column. Phones: full-width, translucent, above the bottom inset; the tab bar hides.

Android adds: share link in the top app bar overflow ("Copy link"); hold and wallet steps happen in S11.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Meta row items | `type.placard`, time `type.monoSmall` | 1 | tabular | spaced, no dots |
| Title | `type.title` | 3 | tabular | |
| Amount line | `type.body` | 2 | tabular | values never split from units |
| Proposer row | `type.caption`, name in `type.label` | 1 | | |
| Verdict line | `type.label` bold | 1 | tabular | |
| Verdict caption | `type.caption` | 2 | tabular | |
| Flag title | `type.label` | 1 | | |
| Flag evidence | `type.caption` | 3 | tabular | |
| Change label | `type.caption` (account), `type.label` (asset) | 1 each | | |
| Signed change | `type.label` | 1 | tabular | sign and colour |
| Before → after | `type.mono` | 1 | tabular | |
| Venue panel keys and values | `type.body`, values right-aligned | 1 | tabular | |
| Instruction name | `type.label`; program id `type.mono` | 1; id wraps anywhere | | |
| Decoded lines | `type.body` | 2 each | tabular | |
| Raw hex | `type.mono` | wraps | | |
| Approval rows | `type.label`, key `type.mono`, state `type.monoSmall` | 1 | tabular | |
| Endpoint rows | `type.monoSmall` | 1 each | tabular | |
| Dock buttons | `type.label` | 1 | tabular | |
| Key line | `type.monoSmall` | 1 | | |

## Data

- `ProposalView`: everything above; `read: VerifiedRead` for the two endpoints, slot and match.
- `DecodedAction` through the wording table; `RiskFlag[]`; `SimulationCheck` for `simulation` (verdict bar, tags, What changes) and `executeCheck` (execute gate).
- Venue panel: `DetailPanelInput` for panel id `venue`; `PerpQuote` for expected fill and liquidation price; `ExposureLine` before and after.
- `SquadronSnapshot.members` for permission chips and approval rows; `timeLockSec`.

## States to render

| State | Dock |
|---|---|
| Needs your vote, clean | "Reject" (outline) and "Approve" (filled) |
| Needs your vote, flagged (stop flag or contradicted simulation or governance change or agent config proposal) | acknowledgement gate, then "Reject" and "Approve anyway" (filled stop) |
| Endpoint mismatch | neutral block "Endpoints disagree. Nothing to sign." |
| You voted, waiting on others | block "You approved. Waiting on 1 more." |
| Approved, time lock running | block with the countdown "Unlocks in 0:42"; "Cancel" (outline) if your key can cancel |
| Approved, unlocked, execute check passed | "Execute check passed" tag above "Execute" (filled pass) and "Cancel" |
| Approved, unlocked, execute check failed | block "Execute check failed. Nothing to sign." and the reason |
| Price limit passed (keeper venue refused) | "Propose again" (filled) |
| Executed, keeper venue waiting | settlement chip "Waiting for keeper" and the execute signature |
| Executed and filled | "Filled" chip, fill signature |
| Rejected or cancelled | block "Rejected. Nothing moved." |
| Time lock 0 and your approval would meet the threshold | "Reject" and "Approve and execute" |
| Watch-only | block "Connect a wallet to vote" with "Connect" |

Also: Raw view open; loading (skeleton of head and 3 sections); font scale 1.3 and 2.0; 320 px reflow; an unknown-program action (its card reads the wording table's unknown lines in review colour).

## Motion

Shared table in README. Decoded and Raw swap in place with no animation. A new approval from someone else: their dart pops in (`motion.normalMs`) and their row state changes in place.

## On-screen words

- Head: "Hedge", "Send", "Close", "Settings change", "Vault 0", "Proposed by", "you", "Propose", "Vote", "Execute", "Agent".
- Status: "Voting", "Approved", "Rejected", "Executed", "Cancelled", "Stale", "Unlocks in 0:42", "Ready to execute".
- Verdict bar: "Simulated as vault", "Request simulated", "Fill by keeper", "Not simulated", "Contradicted", "The request was simulated as the vault.", "A Jupiter keeper fills it after execute.", "No simulation result for this proposal.", "The simulation does not match what this proposal says it does."
- Flags: titles from the decode flag table; "On-chain", "Policy".
- Sections: "What changes", "Venue", "Instructions", "Decoded", "Raw", "Approvals", "Read from".
- What changes: "Vault 0", "Jupiter Perps position", "held until the fill".
- Venue: "Market", "Side", "Short", "Long", "Size", "Collateral", "Limit price", "Expected fill", "Liquidation price", "Net SOL exposure", "Now", "After", "Jupiter 4 s".
- Raw: "Program", "Accounts", "Data", "signer", "writable", "Copy".
- Approvals: "Approved 14:02", "Rejected 14:05", "Waiting on you", "Not yet", "60 s wait after the second approval".
- Read from: "Accounts match", "Accounts differ", "slot 318,204,551", "Proposal on explorer", "Transaction on explorer".
- Dock: "Approve", "Reject", "Approve anyway", "I read the warning above", "Execute", "Cancel", "Approve and execute", "Propose again", "Execute check passed", "Endpoints disagree. Nothing to sign.", "Execute check failed. Nothing to sign.", "You approved. Waiting on 1 more.", "Rejected. Nothing moved.", "Connect a wallet to vote", "Connect", "Signs with Seed Vault, key 5Fq2…Wd8K", "Signs with Solflare, key 5Fq2…Wd8K", "Copy link".

## Test ids

`s10`, `s10-title`, `s10-amount`, `s10-proposer`, `s10-status`, `s10-countdown`, `s10-sim-tag`, `s10-flags`, `s10-flag-<code>`, `s10-changes`, `s10-panel-venue`, `s10-exposure-before`, `s10-exposure-after`, `s10-actions`, `s10-raw-toggle`, `s10-raw`, `s10-approvals`, `s10-endpoints`, `s10-ack`, `s10-approve`, `s10-reject`, `s10-execute`, `s10-cancel`, `s10-repropose`, `s10-explorer-proposal`, `s10-copy-link`.

## Renders

`S10-1280-day-default.png`, `S10-1280-night-default.png`, `S10-390-day-default.png`, `S10-390-night-default.png`, `S10-a360-day-default.png`, `S10-a412-night-default.png`, plus one 390 day render per dock state above (`S10-390-day-flagged.png`, `-mismatch`, `-waiting`, `-locked`, `-ready`, `-exec-failed`, `-repropose`, `-keeper-wait`, `-filled`, `-rejected`, `-approve-execute`, `-watch`), `S10-390-day-raw.png`, `S10-390-day-unknown.png`, `S10-390-day-scale200.png`, `S10-a360-day-scale200.png`, `S10-320-day-default.png`, `S10-pairs.png` (against `ref-S10-1280-day.png` and `ref-S10-390-day.png`).

## Open decisions

1. **Verdict bar position in Cut 2.** When the intelligence panel lands, its verdict (Pass, Review, Stop) could replace this bar or sit under it. Recommendation: the simulation bar stays first, the intelligence verdict follows as the first row of its panel, so Cut 1 layout does not move in Cut 2.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
