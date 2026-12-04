# S04 Create squadron

Apps: web desktop and web 390 (P1, owner's cut). No Android. Builder: WEB-20a (`apps/web/src/features/create/`).

## Design intent

1. A founder creates a new Squads multisig with safe defaults and sees its health before signing.
2. First: the members with their permission chips; then threshold, time lock and rent collector, each with a safe default.
3. The primary action is "Create squadron"; the wallet signs with the create key.
4. Never default to a time lock of zero, to a threshold of one with several members, or to no rent collector.
5. It should feel like filling a short form on a clipboard, with the health check filling in beside it as you go.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Columns | split | 58% form and 42% health preview (sticky) | 1 column, preview after the form | 2% | gap `space.6` |
| Member row | height | ≥ 56 px | ≥ 56 px | 0 | |
| Permission chips | hit area | ≥ 44 px | ≥ 44 px | 0 | `layout.touchTarget` |
| Threshold stepper | hit area per button | ≥ 44 px | ≥ 44 px | 0 | |
| Creation fee line | lines | 1 | 2 | none | |
| Create button | anchor | bottom of the preview card | dock above the bottom inset | 0 | `layout.controlHeight` |
| Health preview update | after any field change | same frame | same frame | none | |

## Must not change

- Health checks and their words are those of S13.
- Permission chip texts "Propose", "Vote", "Execute" match S12.

## Layout structure

- Head: title "Create squadron".
- **Name** input (local label only; not on chain).
- **Members** card: your key first (label "You", chips all on); "Add member" opens an inline row with an address input and three chips; each row has a remove icon button.
- **Threshold**: stepper "2 of 3" with the sentence "2 of 3 members must approve.".
- **Time lock**: segmented choices "1 min", "1 h", "24 h", "Custom"; default "1 h". Zero is reachable only through "Custom" and shows a review line.
- **Rent collector**: default "Vault 0"; option "None" shows a review line.
- **Creation fee**: "Creation fee 0.01 SOL, read from chain" (the value read from the program config; `type.mono` for the value).
- **Health preview** card: the S13 checks H1 to H5 for the configured result, each with pass, review or stop mark and one line.
- "Create squadron" (filled), key line "Signs with Solflare, key 5Fq2…Wd8K". After the signature: result with the new multisig address, copy, "Open squadron".

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Create squadron" | `type.title` | 1 | | |
| Field labels | `type.placard` | 1 | | |
| Inputs | `type.body` (16 px floor on web inputs) | 1 | | addresses in `type.mono` |
| Chips | `type.label` | 1 | | |
| Threshold sentence | `type.body` | 1 | tabular | |
| Health rows | `type.label`, line `type.caption` | 1 and 2 | | |

## Data

- `CreateSquadronArgs` (builders), `MemberPermissions` per member.
- Program config read for the creation fee.
- Health preview from the same check code as S13 run on the draft config.

## States to render

Default (you plus one empty member row), 3 members filled, threshold 1 of 3 (stop line), time lock custom 0 (review), rent collector none (review), invalid address, creating, created, wallet refused, 320 px, font scale 1.3.

## Motion

Shared table in README. A health row changes mark and text in place, no movement.

## On-screen words

"Create squadron", "Name", "Members", "You", "Add member", "Address", "Remove", "Propose", "Vote", "Execute", "Threshold", "2 of 3", "2 of 3 members must approve.", "1 of 3 lets one key move funds alone.", "Time lock", "1 min", "1 h", "24 h", "Custom", "Seconds", "No wait between approval and execute.", "Rent collector", "Vault 0", "None", "Rent from closed proposals stays locked.", "Creation fee", "0.01 SOL", "read from chain", "Health", "Signs with Solflare, key 5Fq2…Wd8K", "Squadron created", "Copy", "Open squadron", "That is not a Solana address.", "Solflare did not sign.", "Try again".

## Test ids

`s04`, `s04-name`, `s04-member-<n>`, `s04-member-<n>-propose`, `s04-member-<n>-vote`, `s04-member-<n>-execute`, `s04-add-member`, `s04-threshold`, `s04-timelock`, `s04-rent-collector`, `s04-fee`, `s04-health`, `s04-health-<check>`, `s04-create`, `s04-result`.

## Renders

`S04-1280-day-default.png`, `S04-1280-night-default.png`, `S04-390-day-default.png`, `S04-390-night-default.png`, `S04-390-day-filled.png`, `S04-390-day-threshold-one.png`, `S04-390-day-timelock-zero.png`, `S04-390-day-created.png`, `S04-320-day-default.png`, `S04-390-day-scale130.png`.

## Open decisions

1. **Default time lock.** Options: 1 min; 1 h; 24 h. Recommendation: 1 h, long enough for a second look, short enough for daily work; the rehearsal squadrons of the ledger use 60 s and set it through "Custom".

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
