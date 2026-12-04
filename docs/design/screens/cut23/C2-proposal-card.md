# C2 Proposal card

Surface: ChatGPT, inline card for `analyze_proposal` and each row opened from `list_proposals` (P1, Cut 3). Builder: MCP-03 (`packages/mcp/src/cards/`), template `ui://opensquadron/proposal.html`. Shared card rules: README "Cards".

## Design intent

1. A person asks about a proposal and sees what it does, whether the checks pass, and how far the votes are.
2. First: the title from the wording table and the verdict chip; then the decoded actions; then approvals and status.
3. The primary action is "Open in OpenSquadron to sign"; the card never signs.
4. Never show a decoded line not from the wording table, and never present a Stop verdict without its deciding finding.
5. It should read like a flight strip from S09, printed on a slip.

## Numeric targets

| Element | Property | c360 | c560 | c760 | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Title | top edge from the card top | ≤ 64 px | ≤ 64 px | ≤ 64 px | 2 | `type.heading` |
| Title | lines | ≤ 3 | ≤ 2 | ≤ 2 | none | |
| Verdict row | position | under the title | same | same | 0 | verdict chip |
| Action lines | rows | 1 per decoded line, at most 6 before "+3 more" | same | same | none | `type.body` |
| Findings shown | count | worst first, at most 3 non-pass | same | same | none | check row |
| Formation | darts | 1 per voter, gate after threshold | same | same | none | formation glyph |
| Columns | layout | 1 | 1 | 2: actions left, findings right | none | gap `layout.columnGap` |
| Card height | total | ≤ 460 px | ≤ 400 px | ≤ 320 px | 8 | |
| Strip edge | colour | by state as S09 | same | same | none | `stroke.stripEdge` |

## Must not change

- The strip edge colours, kind placards, formation glyph and status words of `../cut1/README.md` and S09.
- Decoded wording comes only from `packages/decode/src/words/wording.json`.

## Layout structure

1. Head (README "Cards").
2. **Strip head**: leading edge by state; "#7" in `type.mono`, kind placard ("Swap"), "Agent" tag when `byAgent`; age on the trailing edge.
3. **Title**: "Swap 1.0000 SOL for USDC".
4. **Verdict row**: verdict chip and the deciding finding's number ("1.9% under market"), or "11 of 12 passed".
5. **Actions**: decoded lines from the wording table ("Sell 1.0000 SOL", "Get at least 127.53 USDC", "Route: Orca"); flags from `flags` as × or ! rows.
6. **Findings**: up to 3 non-pass findings as check rows; none: ✓ "All checks pass".
7. **Approvals**: formation glyph with "1 of 2", status word ("Voting", "Approved", "Unlocks 14:05", "Executed", "Rejected").
8. **Foot**: attribution line when a finding's source is Coingecko; "Open in OpenSquadron to sign" ↗ (when status is active or approved) or "Open in OpenSquadron" (finished).

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Index | `type.mono` | 1 | | |
| Kind placard, Agent tag | `type.placard`, `type.tag` | 1 | | |
| Title | `type.heading` | 3 at c360 | tabular | |
| Deciding number | `type.figure` in verdict colour | 1 | tabular | |
| Action lines | `type.body` | 2 each | tabular | |
| Finding rows | title `type.label`, number `type.body` | 1 each | tabular | |
| Approval count and status | `type.monoSmall`, `type.label` | 1 | tabular | |
| Foot action | `type.buttonSmall` | 1 | | |

## Data

`ProposalCard`: `index`, `status`, `proposalKind`, `creator`, `byAgent`, `runId`, `actions` (`DecodedAction[]` through the wording table), `flags`, `verdict`, `findings`, `approvals`, `executableAt`, `link`, `observedAt`.

## States to render

Stop swap (1.9%), Pass swap (0.1%), Review transfer (new recipient), agent proposal with "Agent" tag, approved and time-locked, executed, rejected, 9 action lines folded, c360, c560, c760, host dark.

## Motion

None (README "Card first render").

## On-screen words

"#7", "Swap", "Send", "Hedge", "Close", "Settings change", "Agent", "4 min", "Pass", "Review", "Stop", "1.9% under market", "11 of 12 passed", "All checks pass", "+3 more", "1 of 2", "Voting", "Approved", "Unlocks 14:05", "Executed", "Rejected", "Cancelled", "Powered by Coingecko API", "Open in OpenSquadron to sign", "Open in OpenSquadron"; decoded lines and finding titles from the wording table and S18.

## Test ids

`c2`, `c2-index`, `c2-title`, `c2-verdict`, `c2-actions`, `c2-flags`, `c2-findings`, `c2-finding-<check>`, `c2-approvals`, `c2-status`, `c2-attribution`, `c2-open`.

## Renders

`C2-c360-day-stop.png`, `C2-c560-day-stop.png`, `C2-c760-day-stop.png`, `C2-c560-night-stop.png`, `C2-c360-day-pass.png`, `C2-c360-day-review.png`, `C2-c360-day-agent.png`, `C2-c360-day-locked.png`, `C2-c360-day-executed.png`, `C2-c360-day-many-lines.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
