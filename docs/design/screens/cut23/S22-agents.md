# S22 Agents

Apps: web desktop and web 390 (P0, Cut 3); Android read (A-18, the Agents tab); iOS read (when an iOS task lands). Builder: WEB-19 (`apps/web/src/features/agents/`).

## Design intent

1. A signer sees the squadron's agent: what it may do on chain, whether it is running, and what it did last.
2. First: the agent card with its permission read from chain ("Propose" only, Vote and Execute never); then its state and duties; then its last runs.
3. The primary action depends on state: "Add agent" when there is none, "Run now" when it is active. Pause, resume, fund and remove sit in a menu.
4. Never show the agent with any permission other than what the chain says, and never offer a control that would let the agent vote or execute.
5. It should read like a crew card for a navigator: name, seat, what it is cleared for, its last log entry.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Agent card | top edge, fraction of window height | ≤ 0.18 | ≤ 0.16 | ≤ 0.16 | 0.01 | card |
| Permission row | top edge, fraction of window height | ≤ 0.32 | ≤ 0.34 | ≤ 0.34 | 0.01 | |
| Permission cells | count | 3: Propose, Vote, Execute | 3 | 3 | none | |
| Permission cell | width | equal thirds | equal thirds, ≥ 104 px | ≥ 104 dp | 2 | |
| Columns | split | 58% card and runs, 42% duties and rent | 1 column | 1 column | 2% | gap `layout.columnGap` |
| Metric row | cells | 4: last run, proposals made, SOL for rent, mode | 2 × 2 | 2 × 2 | none | `type.figure` |
| Run rows shown | count before "All runs" | 8 | 5 | 5 | none | |
| Run row | height | ≥ 52 px | ≥ 60 px | ≥ 60 dp | 2 | |
| Rent warning | threshold | below 0.0100 SOL turns review; below 0.0040 SOL turns stop | same | same | none | |
| Primary button | count | 1 filled | 1 filled (dock) | 0 (read) | none | `layout.controlHeight` |

## Must not change

- The S12 member row of the agent: label, key, "Propose" chip in `color.machine`, "Agent" tag. S22 reads the same chain data.
- Magenta (`color.machine`) is the agent's hue; it never appears on a button that signs.
- Config proposals created here open S10 like any other proposal; they follow the S12 checks (remove-member lists spending limits naming the key).

## Layout structure

### Desktop 1280

- Head: title "Agents".
- **Agent card** (left column top): dart outline glyph in `color.machine.base`, label ("Treasury agent"), key "9NaV…h3Xr" with copy, state tag ("Active" pass, "Paused" muted outline, "Not a member" review), and the overflow menu (Pause or Resume, Fund agent, Remove agent).
  - **Permission row**: three cells read from chain. "Propose" with ✓ "Yes"; "Vote" with × "Never"; "Execute" with × "Never". Under the row in `type.monoSmall`: "Read from chain at slot 318,204,551".
  - **Metric row**: "Last run" "14:02"; "Proposals made" "3"; "SOL for rent" "0.0310 SOL"; "Mode" "Rule" or "Model".
- **Runs** section (left column, under the card): one row per `AgentRunRecord`, newest first: time, trigger ("Schedule", "Balance change", "Position change", "New proposal", "Run now"), result ("Proposed #9", "Advised", "Refused by guard", "Error"), and the rule that fired ("Runway"). A row opens S24.
- **Duties** card (right column): three rows with a switch each: "Watch the policy", "Check new proposals", "Write a briefing". Each row has a dotted-underline definition. Switch changes are saved to the server at once (they are not on chain).
- **Rent** card (right column): "SOL for rent" with the value, "About 8 proposals" (rent per proposal 0.0037 SOL), and "Fund agent" (outline) which drafts a transfer proposal in S07 prefilled to the agent key.
- "Run now" (filled) in the head, trailing edge, when the agent is active.

### Add agent (no agent yet)

- Empty card: dart outline, "No agent", "Proposes only. Cannot vote or execute.", and "Add agent" (filled).
- "Add agent" asks the server for a key, then opens a sheet: the key, the permission row with "Propose" ✓ and Vote, Execute ×, the label field, duty switches, and "Create proposal" (filled). The created proposal is an AddMember config proposal with Initiate only; S10 opens with its "Settings change" kind and the agent-config acknowledgement does not apply (a human created it).
- Until the proposal executes, the card shows "Not a member" (review) and "Waiting for #10".

### Web 390

One column in the order: agent card, permission row, metric 2 × 2, duties, rent, runs. "Run now" sits in the dock.

### Android (read)

The Agents tab root. Same order as web 390, no controls: no switches (duties show ✓ or —), no menu, no dock. A run row pushes S24.

### iOS (read)

As Android inside the iOS shell ([ios.md](ios.md)), when an iOS task builds it.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Agents" | `type.title` | 1 | | |
| Agent label | `type.heading` | 1 | | |
| Key | `type.mono` | 1 | | short form, copy |
| State tag | `type.tag` | 1 | | |
| Permission cell name | `type.placard` | 1 | | |
| Permission cell value | `type.label` with glyph | 1 | | |
| Slot line | `type.monoSmall` | 1 | tabular | |
| Metric labels | `type.caption` | 1 | | |
| Metric values | `type.figure` | 1 | tabular | |
| Run row | time `type.monoSmall`, trigger `type.label`, result `type.body`, rule `type.caption` | 1 each | tabular | |
| Duty rows | `type.label` | 1 | | |
| Empty line | `type.body` | 2 | | |

## Data

- `useAgent` → `AgentView` (label, key, state, duties, mode, provider, lastRunAt, proposalsCreated, rentLamports).
- `useSquadron` → `SquadronSnapshot.members` for the permission row (read from chain, never from `AgentView`).
- `useAgentRuns` → `AgentRunRecord[]` for the runs list.
- `AgentCreated.addMember` (`ConfigAction`) for the add flow; `AgentPatch` for pause, resume, duties and run now.

## States to render

No agent, add sheet, not a member (waiting on the AddMember proposal), active, paused, rent low (review), rent too low (stop), run now running ("Running" on the button, disabled), run list empty ("No runs yet"), an agent whose chain permission is not Initiate only (the permission row shows the real bits and a stop flag "Agent can vote" or "Agent can execute"), loading, 320 px, font scale 1.3.

## Motion

Shared tables. "Run now" acknowledges in the same frame (button label "Running"); the new run row appears at the top when the run ends, with no slide. Switches move their thumb over `motion.fastMs`.

## On-screen words

- Head and card: "Agents", "Treasury agent", "Active", "Paused", "Not a member", "Waiting for #10", "Copy", "Pause", "Resume", "Fund agent", "Remove agent", "Run now", "Running".
- Permissions: "Propose", "Vote", "Execute", "Yes", "Never", "Read from chain at slot 318,204,551", "Agent can vote", "Agent can execute".
- Metrics: "Last run", "14:02", "Proposals made", "SOL for rent", "0.0310 SOL", "About 8 proposals", "Mode", "Rule", "Model".
- Runs: "Runs", "All runs", "Schedule", "Balance change", "Position change", "New proposal", "Proposed #9", "Advised", "Refused by guard", "Error", "Runway", "Single asset", "Hedge band", "No runs yet".
- Duties: "Duties", "Watch the policy", "Check new proposals", "Write a briefing".
- Empty and add: "No agent", "Proposes only. Cannot vote or execute.", "Add agent", "Label", "Create proposal".
- Rent: "Rent", "Fund agent", "Low on SOL", "Too little SOL to propose".
- Errors: "Could not read the agent.", "Try again".

## Test ids

`s22`, `s22-card`, `s22-key`, `s22-state`, `s22-perm-propose`, `s22-perm-vote`, `s22-perm-execute`, `s22-slot`, `s22-last-run`, `s22-proposals`, `s22-rent`, `s22-mode`, `s22-runs`, `s22-run-<runId>`, `s22-duty-watch`, `s22-duty-audit`, `s22-duty-briefing`, `s22-run-now`, `s22-menu`, `s22-pause`, `s22-resume`, `s22-fund`, `s22-remove`, `s22-add`, `s22-add-create`.

## Renders

`S22-1280-day-default.png`, `S22-1280-night-default.png`, `S22-390-day-default.png`, `S22-390-night-default.png`, `S22-390-day-empty.png`, `S22-390-day-add.png`, `S22-390-day-not-member.png`, `S22-390-day-paused.png`, `S22-390-day-rent-low.png`, `S22-390-day-wrong-permission.png`, `S22-a360-day-default.png`, `S22-a412-night-default.png`, `S22-320-day-default.png`, `S22-390-day-scale130.png`.

## Open decisions

1. **Agent name.** Options: "Treasury agent" (plain); a call sign like the look's "Navigator". Recommendation: "Treasury agent" as the default label, editable; a call sign is one more word a weak reader must learn.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
