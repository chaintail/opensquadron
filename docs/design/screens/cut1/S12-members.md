# S12 Members

Apps: web desktop and web 390 (read in Cut 1; changes are P1), Android (read). Builders: WEB-12 (`apps/web/src/features/members/`), A-11 (`feature/members/`).

## Design intent

1. A signer checks who can propose, vote and execute, and the squadron's governance settings, all read from chain.
2. First: the member rows with their permission chips; then threshold, time lock, config authority and rent collector.
3. In Cut 1 there is no primary action; each key has copy and explorer. Config proposals (P1) add "Propose change" here later.
4. Never show a permission the chain does not store, and never present an agent as able to vote.
5. It should read like a crew list pinned in the cockpit: names, keys, and a plain yes or no per permission.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| First member row | top edge, fraction of window height | ≤ 0.26 | ≤ 0.24 | ≤ 0.24 | 0.01 | |
| Member row | height | ≥ 56 px | ≥ 64 px | ≥ 64 dp | 0 | |
| Permission chips | per row | 3 (Propose, Vote, Execute), off ones outlined and hatched | 3 | 3 | none | |
| Columns | desktop | 62% members and 38% settings | 1 column | 1 column | 2% | |
| Key | lines | 1 short form; full on copy | 1 | 1 | none | `type.mono` |
| Settings card rows | count | 4 | 4 | 4 | none | |

## Must not change

- Permission chip words "Propose", "Vote", "Execute" (S04 uses the same).
- "On-chain" tag on the settings card.

## Layout structure

- Head: title "Members", line "Read from chain at slot 318,204,551."
- **Members** card: per member: avatar (initials; agent: dart in magenta), label (or "Unlabelled"), short key with copy, three permission chips (on: ink fill with a check; off: outlined, hatched, the word in `color.text.muted`), kind tag "Agent" for agents.
- **Settings** card with the "On-chain" tag: "Threshold" ("2 of 2"), "Time lock" ("60 s"), "Config authority" ("None, changes need a vote" or a short key with a review line "One key can change the members alone"), "Rent collector" ("Vault 0" or "None").
- **Spending limits** (only when present): rows with amount, period, members, destinations.
- An agent row reads "Propose" on and "Vote" and "Execute" off, with the line "Can propose. Cannot approve or execute."

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Members" | `type.title` | 1 | | |
| Slot line | `type.caption` | 1 | tabular | |
| Label | `type.label` | 1 | | |
| Key | `type.mono` | 1 | | |
| Chips | `type.monoSmall` | 1 | | |
| Settings labels and values | `type.body` | 1 | tabular | |
| Agent line | `type.caption` in `color.machine.base` | 1 | | |

## Data

- `SquadronSnapshot`: `members` (`Member`: `key`, `initiate`, `vote`, `execute`, `label`, `kind`), `threshold`, `timeLockSec`, `configAuthority`, `rentCollector`, `spendingLimits`, `slot`.

## States to render

Default (2 humans), with an agent member, with a config authority set (review), with a spending limit, loading, error, 320 px, font scale 1.3.

## Motion

Shared table in README.

## On-screen words

"Members", "Read from chain at slot 318,204,551.", "Propose", "Vote", "Execute", "Agent", "You", "Unlabelled", "Copy", "Explorer", "Can propose. Cannot approve or execute.", "Settings", "On-chain", "Threshold", "2 of 2", "Time lock", "60 s", "Config authority", "None, changes need a vote", "One key can change the members alone", "Rent collector", "Vault 0", "None", "Spending limits", "per day", "per week", "per month", "once", "Could not read members from either endpoint.", "Try again".

## Test ids

`s12`, `s12-member-<key>`, `s12-member-<key>-propose`, `s12-member-<key>-vote`, `s12-member-<key>-execute`, `s12-member-<key>-agent`, `s12-threshold`, `s12-timelock`, `s12-config-authority`, `s12-rent-collector`, `s12-spending-limits`.

## Renders

`S12-1280-day-default.png`, `S12-1280-night-default.png`, `S12-390-day-default.png`, `S12-390-night-default.png`, `S12-a360-day-default.png`, `S12-a412-night-default.png`, `S12-390-day-agent.png`, `S12-390-day-authority.png`, `S12-390-day-limits.png`, `S12-320-day-default.png`, `S12-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
