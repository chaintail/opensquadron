# S25 Briefing

Apps: web desktop and web 390 (P1, Cut 3); Android read (A-18). Not on iOS. Builder: WEB-19 (`apps/web/src/features/agents/`), on the briefing duty AGT-06.

## Design intent

1. A signer catches up in one read: what the treasury is worth, what changed, what broke a rule, what waits, and what the agent did.
2. First: NAV and its change since the last briefing; then breaches; then pending proposals; then agent actions.
3. The primary action is opening a linked item; there is no filled button.
4. Never write a number in the briefing that is not linked to where it came from, and never let prose stand in for a figure.
5. It should read like the morning brief clipped to a pilot's kneeboard: five short blocks, numbers first.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| NAV figure | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | `type.display` |
| Blocks | count and order | 5: NAV, Changes, Breaches, Pending, Agent | 5 | 5 | none | section header with ruler |
| Rows per block | before "All" | 5 | 3 | 3 | none | |
| Row | height | ≥ 48 px | ≥ 56 px | ≥ 56 dp | 2 | |
| Prose | lines per block | ≤ 2 | ≤ 3 | ≤ 3 | none | `type.body`, `layout.proseMax` |
| Content width | desktop | ≤ `layout.detailMax`, centred in the content column | full | full | 2 | |
| Filled buttons | count | 0 | 0 | 0 | none | |

## Must not change

- S05's NAV figure format; the briefing's NAV is the same value at the briefing's time, with its time.
- Flight strips for pending proposals are the S09 strips, unchanged.

## Layout structure

### Desktop 1280 and web 390 (one column)

- Head: title "Briefing", time "Today 08:00" in `type.monoSmall`, and a menu of older briefings ("3 Dec 08:00").
- **NAV** block: NAV in `type.display`, change since the last briefing "+$12.40 since 3 Dec" in pnl colour with the sign; runway "8.0 months".
- **Changes** block: rows such as "SOL −2.1%", "Vault 0 +25.00 USDC", "Position SOL short closed"; each row links to its asset, proposal or position.
- **Breaches** block: rule rows (README) for each breach; none: ✓ "All rules hold". Links to S23.
- **Pending** block: S09 flight strips of proposals waiting on votes or execution.
- **Agent** block: rows from the runs since the last briefing: "Proposed #9", "Advised", "Checked #8 Pass"; each links to S24.
- Under the blocks, at most 2 lines of the agent's written summary in `color.machine.text`, labelled "Agent's summary", folded with "More".
- Attribution row, line form, under the NAV block when its values use Coingecko prices.

### Android (read)

Pushed from the Agents tab ("Briefing" row). Same blocks; links push the Android screens that exist and otherwise open nothing (the row shows no chevron).

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Briefing" | `type.title` | 1 | | |
| Time | `type.monoSmall` | 1 | tabular | |
| NAV | `type.display` | 1 | tabular | cents half size |
| NAV change | `type.label` in pnl colour | 1 | tabular | sign always |
| Block placards | `type.placard` | 1 | | |
| Change rows | `type.body` | 1 | tabular | |
| Agent rows | `type.label`, result `type.caption` | 1 each | tabular | |
| Agent's summary | `type.body` in `color.machine.text` | 2 folded | tabular | |

## Data

- No `Briefing` type exists in the contracts yet (change request in README). Until it does: the latest `AgentRunRecord` with trigger `schedule` and duty briefing, plus `SquadronOverview` at that time, `PolicyEvaluation[]` for breaches, `ProposalView[]` for pending, `AgentRunRecord[]` since the previous briefing for the Agent block.
- The written summary is the text the `LlmProvider` writes for kind `briefing` (template text in rule mode).

## States to render

Default, no breaches, nothing pending ("Nothing waits"), no agent actions ("No agent runs"), first briefing (no change line), no briefing yet (empty: line, how to fill, action "Agents"), older briefing chosen, rule mode summary, loading, 320 px, font scale 1.3.

## Motion

Shared tables. Choosing an older briefing replaces the content with no animation.

## On-screen words

"Briefing", "Today 08:00", "3 Dec 08:00", "NAV", "+$12.40 since 3 Dec", "Runway", "8.0 months", "Changes", "SOL −2.1%", "Vault 0 +25.00 USDC", "Position SOL short closed", "Breaches", "All rules hold", "Pending", "Nothing waits", "Agent", "Proposed #9", "Advised", "Checked #8 Pass", "No agent runs", "Agent's summary", "More", "All", "Powered by Coingecko API", "No briefing yet", "Turn on Write a briefing in Agents.", "Agents", "Could not read the briefing.", "Try again".

## Test ids

`s25`, `s25-time`, `s25-history`, `s25-nav`, `s25-changes`, `s25-breaches`, `s25-pending`, `s25-agent`, `s25-summary`, `s25-attribution`.

## Renders

`S25-1280-day-default.png`, `S25-1280-night-default.png`, `S25-390-day-default.png`, `S25-390-night-default.png`, `S25-390-day-calm.png` (no breaches, nothing pending), `S25-390-day-first.png`, `S25-390-day-empty.png`, `S25-a360-day-default.png`, `S25-320-day-default.png`, `S25-390-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
