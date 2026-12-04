# S24 Agent run, and the "Why" panel of S10

Apps: web desktop and web 390 (P0, Cut 3); Android read (A-18, with the "Why" panel). Not on iOS. Builders: WEB-19 (`apps/web/src/features/agents/`, S24), WEB-23 (`apps/web/src/panels/why/`, the panel), A-18 (`feature/agents/`, `panel/why/`).

## Design intent

1. A signer checks exactly why the agent proposed something: what started it, the numbers it read with their sources, the options it computed and the one it chose.
2. First: the trigger and the result ("Proposed #9"); then the rule that fired with its numbers; then inputs, options and the choice.
3. The primary action is "Open proposal #9"; "Export JSON" is secondary (web).
4. Never show a number without its source and age, and never let the agent's reason read as a fact: it is labelled as the agent's.
5. It should read like a navigator's log entry: time, reason for the turn, the fixes taken, the heading chosen.

## Numeric targets

### S24

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Result line | top edge, fraction of window height | ≤ 0.18 | ≤ 0.18 | ≤ 0.18 | 0.01 | `type.title` |
| Rule card | top edge, fraction of window height | ≤ 0.34 | ≤ 0.40 | ≤ 0.40 | 0.01 | |
| Sections | order | Rule, Inputs, Options, Choice, Proposal, Record | same | same | none | section header with ruler |
| Inputs table | columns | name, value, source, age | name and value; chip under | same | none | |
| Options | rows | 1 per `AgentRunOption`, chosen one first with ✓ | same | same | none | |
| Option row | height | ≥ 56 px | ≥ 72 px | ≥ 72 dp | 2 | |
| Hashes | form | 8 and 4 hex with copy | same | same | none | `type.mono` |
| Filled buttons | count | 1 ("Open proposal #9") | 1 (dock) | 1 | none | `layout.controlHeight` |

### "Why" panel in S10

| Element | Property | Desktop (detail column) | Web 390 | Android 360 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Panel | position | after the intelligence panel (S10 order) | same | same | 0 | section header "Why" |
| Panel | shown | only when the proposal's memo names an agent run | same | same | none | |
| Rule line | lines | 1 | 2 | 2 | none | `type.label` |
| Number rows | count | at most 4 (rule's current and limit, and the option's effect) | same | same | none | |
| Panel height | at most | 40% of window height before "Full run" | 50% | 50% | 0.02 | |

## Must not change

- S10's panel order: venue, intelligence, "Why". A human proposal shows no "Why" panel and no empty card.
- `color.machine` marks the agent's reason and options; facts read from chain stay ink.
- Run records are append-only; S24 has no edit or delete.

## Layout structure

### S24 (desktop and web 390)

- Head: back to "Agents", meta row with "Run" and the time "14:02:11", trigger placard ("Schedule").
- **Result line** (`type.title`): "Proposed #9", "Advised, no proposal", "Refused by guard" or "Error". Status tag beside it.
- **Rule** card: the evaluation that fired, as a rule row (README): "Single asset JUP 18%" limit "max 10%" × "Breach", tag "Policy". Under it every other breached rule of the run.
- **Inputs** section: table of `NamedReading`s with friendly names: "SOL price" "$130.05" "Coingecko" "12 s"; "JUP pool reserve" "$812,400" "Coingecko" "40 s"; "Vault 0 JUP" "52,000 JUP" "Chain" "slot 318,204,551". Attribution row, line form, under the table when a Coingecko reading is in it.
- **Options** section: one row per option, the chosen one first with ✓ and the machine wash: summary in `type.label` ("Sell 52,000 JUP for USDC in 3 tranches"), tranche bar when tranched, and the effect cells ("Single asset JUP 9.8%", "Pool impact 0.98%"). Other options follow without the wash.
- **Choice** section: "Chosen by rule" or "Chosen by model" with the model name in `type.mono`; the reason as a quote block in `color.machine.text`, labelled "Agent's reason".
- **Proposal** section: "#9" with its title from the wording table, the creation signature short form with copy and ↗ explorer link.
- **Record** section: "Policy v3" with the hash, "Inputs hash" with copy, "Run id" in mono.
- Dock (390) or head (desktop): "Open proposal #9" (filled); "Export JSON" (outline, web only).

### "Why" panel in S10

1. Section header "Why" with the dart outline glyph in `color.machine.base`.
2. Rule line: "Single asset JUP 18%, max 10%" with the "Policy" tag.
3. Number rows: "Before" "18%" and "After" "9.8%"; "Pool impact" "0.98%" limit "max 1.00%"; each with its reading chip.
4. "Agent's reason" one line, `color.machine.text`, from `AgentRunChoice.reason`, ellipsis after 2 lines with "More".
5. "Full run" text button → S24.
6. Attribution row, line form, when a Coingecko reading is shown.

### Android (read)

S24 pushed from a run row on the Agents tab; same order as web 390; no "Export JSON". The "Why" panel in S10 as above.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Meta row | `type.placard`, time `type.monoSmall` | 1 | tabular | |
| Result line | `type.title` | 2 | tabular | |
| Rule row | as README rule row | 1 desktop, 2 phone | tabular | |
| Inputs table | name `type.body`, value `type.body` right-aligned, source and age `type.monoSmall` | 1 each | tabular | |
| Option summary | `type.label` | 2 | tabular | |
| Effect cells | `type.caption` | 1 | tabular | |
| Agent's reason | `type.body` in `color.machine.text` | 4 in S24, 2 in the panel | tabular | |
| Model name, hashes, run id | `type.mono` | 1 | | copy |
| Panel rule line | `type.label` | 1 desktop, 2 phone | tabular | |

## Data

- `useAgentRun` → `AgentRunRecord` (trigger, at, policyHash, inputsHash, inputs as `NamedReading[]`, evaluations, options with `effect`, chosen, proposal, status, error).
- `WhyPanelInput` (`DetailPanelInput<AgentRunRecord>`) for the panel; the run id comes from the proposal's `agent:<runId>` memo.
- `PolicyEvaluation` for rule rows; `DecodedAction` via the wording table for the proposal title.

## States to render

S24: proposed (tranched sell), advised with no proposal (no Proposal section; result "Advised, no proposal"), refused by guard (reason line in stop colour), error (the error text in `type.mono`), chosen by model, loading, 320 px, font scale 1.3 and 2.0. Panel: agent swap, agent hedge, long reason folded, human proposal (no panel, render shows S10 unchanged).

## Motion

Shared tables. "More" in the panel expands the reason in place (`motion.normalMs`).

## On-screen words

- Head: "Run", "Agents", "Schedule", "Balance change", "Position change", "New proposal", "Run now".
- Result: "Proposed #9", "Advised, no proposal", "Refused by guard", "Error".
- Sections: "Rule", "Inputs", "Options", "Choice", "Proposal", "Record", "Why".
- Rule and numbers: "Single asset", "JUP 18%", "max 10%", "Breach", "Policy", "Before", "After", "9.8%", "Pool impact", "0.98%", "max 1.00%".
- Inputs: "SOL price", "JUP pool reserve", "Vault 0 JUP", "52,000 JUP", "Coingecko", "Chain", "slot 318,204,551", "Powered by Coingecko API".
- Options: "Sell 52,000 JUP for USDC in 3 tranches", "3 tranches", "Chosen".
- Choice: "Chosen by rule", "Chosen by model", "Agent's reason", "More".
- Proposal and record: "Policy v3", "Inputs hash", "Run id", "Copy", "Explorer", "Open proposal #9", "Export JSON", "Full run".
- Errors: "Could not read this run.", "Try again".

## Test ids

`s24`, `s24-result`, `s24-trigger`, `s24-rule`, `s24-inputs`, `s24-input-<name>`, `s24-options`, `s24-option-<id>`, `s24-chosen`, `s24-reason`, `s24-proposal`, `s24-policy-hash`, `s24-inputs-hash`, `s24-open`, `s24-export`, `s24-attribution`, `s10-panel-why`, `s10-why-rule`, `s10-why-reason`, `s10-why-full`.

## Renders

`S24-1280-day-default.png`, `S24-1280-night-default.png`, `S24-390-day-default.png`, `S24-390-night-default.png`, `S24-390-day-advised.png`, `S24-390-day-refused.png`, `S24-390-day-error.png`, `S24-390-day-model.png`, `S24-a360-day-default.png`, `S24-320-day-default.png`, `S24-390-day-scale200.png`, `S10-390-day-why.png`, `S10-1280-day-why.png`, `S10-a360-day-why.png`, `S10-390-day-why-human.png`.

## Open decisions

1. **Reason in the panel.** Options: the agent's reason first; the rule and numbers first. Recommendation: rule and numbers first, reason after, so a signer reads facts before prose.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
