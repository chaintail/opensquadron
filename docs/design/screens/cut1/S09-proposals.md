# S09 Proposals

Apps: web desktop, web 390, Android. Builders: WEB-06 (`apps/web/src/features/proposals/`), A-09 (`feature/proposals/`). Reference: `reference.html`, screen S09.

## Design intent

1. A signer comes here to clear their queue: see each proposal as a strip, read its title, and open the one that needs them.
2. "Needs you" is the first tab and its first strip is the first thing under the tabs; on desktop the top strip is already open beside the list.
3. The primary action is opening a strip; the list itself never signs.
4. Never let a strip claim more than the chain says: approvals, countdown and stale state come from the proposal account as read.
5. It should read like a strip board in a tower: one strip per proposal, coloured edge for whose move it is.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Tabs | top edge, fraction of window height | ≤ 0.24 | ≤ 0.18 | ≤ 0.18 | 0.01 | `type.label` |
| First strip | top edge, fraction of window height | ≤ 0.32 | ≤ 0.24 | ≤ 0.25 | 0.01 | `space.5` under the tabs |
| List column | width | between 360 and 440 px | full width less `layout.gutter` × 2 | full width less `layout.gutter` × 2 | 2 | |
| Detail column | width | rest of the content, at most `layout.readingMax` | pushed screen | pushed screen | 2 | gap `space.6` |
| Strips visible without scrolling | count at default state | ≥ 5 | ≥ 4 | ≥ 3 | none | |
| Strip | height at one-line title | ≥ 44 px | ≥ 44 px | ≥ 48 dp | 0 | `layout.touchTarget` |
| Gap between strips | | `space.2` | `space.2` | `space.2` | 0 | |
| Title | lines | ≤ 2 | ≤ 2 | ≤ 2 | none | `type.heading` |
| Strip foot items | lines | 1 at 320 px and font scale 1.3 | 1 | 1 | none | |
| Countdown chip | width change while ticking | 0 px | 0 px | 0 dp | 0 | tabular digits |

## Must not change

- The flight strip, formation glyph, tags and countdown chip of README; S05 uses the same strips.
- The tab order: Needs you, Active, History.
- The desktop detail column is S10 itself, not a summary.

## Layout structure

### Desktop 1280

- Page head: title "Proposals", one line under it in `type.body` `color.text.secondary`: "2 of 2 signers approve before anything moves." (threshold sentence from the snapshot).
- Segmented tabs under the head, left aligned with the list column; each tab has its count in `type.monoSmall`.
- Board: list column (sticky, scrolls inside its own height under the top bar) and detail column (S10 of the selected strip). The first strip of the current tab is selected on arrival; the selected strip has an ink ring.
- Filter row (Active and History only): vault and kind as two dropdown chips at the trailing edge of the tab row.
- Between 900 and 1180 px the detail column drops: a strip opens S10 in place with a back link.

### Web 390

- Title "Proposals" in `type.title`, tabs as a full-width segmented control under it (three equal segments).
- Strips fill the width; a strip opens S10 as a pushed screen.
- History groups by day with a placard day header ("Today", "3 Dec").

### Android

- Same as web 390. Tabs are a Material segmented button row with counts.
- A Telegram or push link opens S10 directly with S09 below it in the back stack.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Proposals" | `type.title` | 1 | | |
| Threshold sentence | `type.body` | 1 | tabular | desktop only |
| Tab labels | `type.label` | 1 | count in `type.monoSmall` | |
| Index "#3" | `type.mono` | 1 | | |
| Kind and vault placards | `type.placard` | 1 | | ellipsize kind first |
| Age | `type.monoSmall` | 1 | tabular | |
| Title | `type.heading` | 2 | tabular | from `wording.json` |
| Amount in foot | `type.label` | 1 | tabular | never truncated |
| Chips, count, countdown | `type.monoSmall` | 1 | tabular | |
| Day header | `type.placard` | 1 | | History |

## Data

- `ProposalView` per proposal: `index`, `kind`, `status`, `stale`, `statusAt`, `executableAt` (countdown), `threshold`, `approved`, `rejected`, `creator`, `vaultIndex`, `actions` (title from the first non-budget action through the wording table), `flags` (warning dot when any is `warn` or `danger`), `simulation` (chip).
- `SquadronSnapshot.members` for which keys vote and whether the creator is an agent.
- Tab membership: Needs you = your key can vote and has not, or approved and unlocked and your key can execute; Active = status `active` or `approved`; History = `executed`, `rejected`, `cancelled`.

## States to render

- Needs you with 1 strip (the reference), with 4 strips, and empty.
- Active with a strip waiting on others, one approved and counting down, one ready to run.
- History with executed, rejected and cancelled strips.
- A flagged strip (stop edge, warning chip), a stale strip, an agent-proposed strip.
- Loading skeleton (3 strips); error under the tabs with cached strips kept.
- Watch-only: no "you" edges; Needs you tab hidden, Active first.
- Font scale 1.3 and 320 px reflow.

## Motion

Shared table in README. Selecting a strip on desktop swaps the detail column with no animation (repeated action). A strip that changes tab (you approved) stays in place until the next visit; it never slides out under the finger.

## On-screen words

- "Proposals", "Needs you", "Active", "History", "2 of 2 signers approve before anything moves.", "All vaults", "All kinds", "Today".
- Kinds: "Send", "Swap", "Hedge", "Close", "Settings change", "Unknown".
- Status in the strip foot: "1 of 2", "1 rejected", "Unlocks in 0:42", "Ready to execute", "Executed", "Rejected", "Cancelled", "Not sent", "Try again".
- Chips: "Simulated as vault", "Not simulated", "Contradicted", "Request simulated", "Fill by keeper", "Stale", "Agent", "Unknown program", "New recipient".
- Ages: "now", "4 min", "2 h", "3 Dec".
- Empty Needs you: "Nothing needs you", "Proposals that need your vote show here.", action "Active proposals".
- Empty Active: "No open proposals", "Create one from Send or the hedge planner.", action "Send".
- Empty History: "No finished proposals yet".
- Error: "Could not read proposals from either endpoint.", "Try again".

## Test ids

`s09`, `s09-tab-needs`, `s09-tab-active`, `s09-tab-history`, `s09-row-<index>`, `s09-row-<index>-approvals`, `s09-row-<index>-countdown`, `s09-row-<index>-stale`, `s09-row-<index>-agent`, `s09-row-<index>-warning`, `s09-filter-vault`, `s09-filter-kind`, `s09-empty`, `s09-error`.

## Renders

`S09-1280-day-default.png`, `S09-1280-night-default.png`, `S09-390-day-default.png`, `S09-390-night-default.png`, `S09-a360-day-default.png`, `S09-a412-night-default.png`, `S09-390-day-active.png`, `S09-390-day-history.png`, `S09-390-day-flagged.png`, `S09-390-day-empty.png`, `S09-390-day-loading.png`, `S09-390-day-watch.png`, `S09-320-day-default.png`, `S09-390-day-scale130.png`, `S09-pairs.png` (against `ref-S09-1280-day.png` and `ref-S09-390-day.png`).

## Open decisions

1. **Tabs or stacked bays.** The reference entry stacks the groups as bays in one list; the plan names tabs. Options: tabs; bays. Recommendation: tabs, as the plan says, because History grows without bound and would push Active out of view.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
