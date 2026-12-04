# S13 Health

Apps: web desktop and web 390, Android (read). Builders: WEB-12 (`apps/web/src/features/health/`), A-11 (`feature/health/`). Checks H1 to H5 are P0; H6 and H7 are P1 and absent until built.

## Design intent

1. A signer checks whether the squadron's setup is safe, with the evidence for each check.
2. First: a summary line with the count of passed checks, then each check as a preflight row.
3. The primary action, where a check fails and a config action exists, is "Propose fix" (P1 on web); in Cut 1 "Cancel" on a lingering approved proposal is the one action.
4. Never call a squadron safe on checks that did not run, and never hide the evidence behind a score.
5. It should read like a preflight checklist: one line per item, a mark, the reason.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Summary bar | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | verdict wash |
| Check row | height | ≥ 56 px | ≥ 64 px | ≥ 64 dp | 0 | |
| Check mark | size and shape | 20 px circle (pass), square (warn), diamond (danger) | same | 20 dp | 0 | verdict roles |
| Evidence | lines | ≤ 3 | ≤ 4 | ≤ 4 | none | `type.caption` |
| Column | width | ≤ `layout.readingMax` | full | full | 2 | |

## Must not change

- Severity shapes match the S03 health dot.
- Check names below are fixed.

## Layout structure

- Head: title "Health".
- Summary bar: "5 of 5 checks pass" (pass), or "1 check needs a look" (review), or "1 check fails" (stop), with a caption "Read from chain at slot 318,204,551.".
- Preflight card, one row per check: mark, check name, one line of evidence, severity tag on the trailing edge; failing rows add their action.
- **Approved but not executed** list (from H5): strips (S09 style) with "Cancel".

Checks:

| Id | Name | Pass evidence | Fail evidence |
|---|---|---|---|
| H1 | Time lock | "60 s between approval and execute." | "No wait between approval and execute." |
| H2 | Threshold | "2 of 2 must approve." | "1 of 3 lets one key move funds alone." |
| H3 | Controlled multisig | "No config authority. Changes need a vote." | "One key can change members alone." |
| H4 | Spending limits | "No spending limits." | "1 limit lets a key spend 500.00 USDC a month without a vote." |
| H5 | Approved, not executed | "None waiting." | "2 approved proposals can still be executed." |
| H6 | Durable nonce (P1) | "No durable nonce in use." | "A nonce keeps a signed transaction valid indefinitely." |
| H7 | Rent collector (P1) | "Rent returns to Vault 0." | "Rent from closed proposals stays locked." |

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Health" | `type.title` | 1 | | |
| Summary | `type.label` bold | 1 | tabular | |
| Check name | `type.label` | 1 | | |
| Evidence | `type.caption` | 3 | tabular | |
| Severity tag | `type.monoSmall` | 1 | | |

## Data

- `RiskFlag` with `code: "HEALTH"` (and `STALES_PENDING_PROPOSALS`, `ORPHANED_SPENDING_LIMIT`, `NONCE_USE` where they map) with `severity` and `evidence`.
- `SquadronSnapshot` for the slot; `ProposalView[]` for H5.

## States to render

All pass, one warn, one danger, H5 with 2 lingering proposals, loading, error, 320 px, font scale 1.3.

## Motion

Shared table in README.

## On-screen words

"Health", "5 of 5 checks pass", "1 check needs a look", "1 check fails", "Read from chain at slot 318,204,551.", "Time lock", "Threshold", "Controlled multisig", "Spending limits", "Approved, not executed", "Durable nonce", "Rent collector", the evidence lines in the table above, "Pass", "Look", "Stop", "Cancel", "Propose fix", "Could not read the squadron from either endpoint.", "Try again".

## Test ids

`s13`, `s13-summary`, `s13-check-h1` to `s13-check-h7`, `s13-check-<id>-evidence`, `s13-lingering`, `s13-lingering-<index>-cancel`.

## Renders

`S13-1280-day-default.png`, `S13-1280-night-default.png`, `S13-390-day-default.png`, `S13-390-night-default.png`, `S13-a360-day-default.png`, `S13-a412-night-default.png`, `S13-390-day-warn.png`, `S13-390-day-danger.png`, `S13-390-day-lingering.png`, `S13-320-day-default.png`, `S13-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
