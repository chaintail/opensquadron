# S23 Policy

Apps: web desktop and web 390 (P0, Cut 3); Android read (A-18); iOS read (when an iOS task lands). Builder: WEB-18 (`apps/web/src/features/policy/`), on POL-01.

## Design intent

1. A signer sees the rules the treasury set for itself, whether each one holds right now, and which ones the chain enforces.
2. First: the breach count and the rule rows in breach; then every advisory rule tagged "Policy"; then the on-chain group tagged "On-chain".
3. The primary action is "Edit policy", which ends in a member's message signature; "Export JSON" is secondary.
4. Never mix an advisory rule with an on-chain setting, and never show a figure built from Coingecko prices without the attribution under it.
5. It should read like the standing orders pinned in a cockpit: numbered, short, each with a tick or a cross.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Breach summary | top edge, fraction of window height | ≤ 0.18 | ≤ 0.16 | ≤ 0.16 | 0.01 | verdict bar of S10 |
| First rule row | top edge, fraction of window height | ≤ 0.30 | ≤ 0.32 | ≤ 0.32 | 0.01 | rule row |
| Rule row | height | ≥ 52 px | ≥ 64 px (two lines) | ≥ 64 dp | 2 | |
| Rule row | cells | name, current, limit, glyph, tag | name and tag; then current, limit, glyph | same as 390 | none | |
| Groups | order | "Policy" rules, then "On-chain" | same | same | none | `layout.sectionGap*` between |
| Policy rows | count | 10 fields (below) | 10 | 10 | none | |
| On-chain rows | count | 4: threshold, time lock, agent permission, spending limits | 4 | 4 | none | |
| Columns | split | 62% rules and 38% version card | 1 column | 1 column | 2% | gap `layout.columnGap` |
| Attribution row | anchor | directly under "Prices used", the last block of the "Policy" group | same | same | 0 | line form |
| Prices used | rows | 1 per held asset | same | same | none | |
| Edit form fields | height | `layout.controlHeight` | same | absent | 0 | |
| Filled buttons | count | 1 ("Edit policy"; in edit mode "Sign policy") | 1 | 0 | none | |

## Must not change

- Tags "Policy" (`color.machine`) and "On-chain" (ink outline), exactly as README.
- On-chain values are read from the squadron snapshot, never from the policy document; changing them is a config proposal through S12, not an edit here.
- The attribution line and link: exactly the values in the attribution table below, from the G-CG1 file.

## Layout structure

### Desktop 1280

- Head: title "Policy", version "v3" in `type.mono`, "Edit policy" (filled), "Export JSON" (outline).
- **Breach summary** bar: stop wash with × and "2 breaches", or pass wash with ✓ "All rules hold". Caption: "Checked 14:02".
- **Policy** group (left column), section placard "Policy" with ruler. Rule rows in this order:
  1. "Monthly spend": "$40.00".
  2. "Runway": current "8.0 months", limit "min 6 months".
  3. "Single asset": per asset over the cap first, "SOL 81%" limit "max 60%".
  4. "Price tolerance": "max 0.50%".
  5. "Price sources apart": "max 1.00%".
  6. "Pool impact": "max 1.00%".
  7. "Hedge band": per symbol, "SOL 35% hedged" limit "50% to 65%".
  8. "Leverage": "1.2x" limit "max 2.0x".
  9. "Agent may propose": "Yes" or "No".
  10. "Proposals per day": "1 today" limit "max 3".
  - Rows 1, 4, 5, 6, 9 and 10 have no live state (settings); they show the value only, without a glyph.
  - **Prices used** block, closing the group: one row per held asset with its Coingecko price and reading chip ("SOL $130.05 Coingecko 12 s"), the deepest pool's reserve ("Pool $4,210,000"), and for a long-tail token its "Mark value" and "Liquidity value" side by side with the gap ("−18.4%").
  - Directly under the block: the attribution row, line form (see "Attribution").
- **On-chain** group (left column, under it), placard "On-chain": "Threshold" "2 of 3"; "Time lock" "60 s"; "Agent permission" "Propose only" ✓ (× and "Can vote" in stop if not); "Spending limits" "None" or one row per limit. Each row carries the "On-chain" tag and a ↗ link to S12.
- **Version** card (right column): "Version 3", "Hash 9f2c41ab…7e10" with copy, "Signed by Desk wallet 5Fq2…Wd8K", "Signed 3 Dec 14:02". Under it "Agent reads v3" when the agent's last run used this hash, or "Agent reads v2" in review.

### Edit mode (web)

- "Edit policy" turns each policy row's value into a field in place (money, months, percent and count fields with units after the input; hedge band as two percent fields; "Agent may propose" as a switch). On-chain rows stay read-only.
- The head shows "Cancel" (outline) and "Sign policy" (filled). "Sign policy" opens S11 with the message-sign purpose: the wallet signs the policy text (version and hash); the hold runs `motion.holdToConfirmMs`.
- After signing: toast "Policy v4 signed"; the rows re-evaluate in place; the version card shows v4.
- Validation next to each field: "Enter a number from 0 to 100.", "Min is above max."

### Web 390

One column: head (title and version; "Edit policy" in the dock), breach summary, Policy group, Prices used, attribution row, On-chain group, version card. Rule rows wrap to two explicit lines: name and tag; then current, limit and glyph.

### Android (read)

Pushed from the Agents tab ("Policy" row). Same as web 390 without the dock and without edit.

### iOS (read)

As Android inside the iOS shell ([ios.md](ios.md)), when an iOS task builds it.

## Attribution

Taken from `docs/listings/coingecko-attribution.md` section 3 (task G-CG1). `check-attribution.mjs` compares these two cells with that file.

| Field | Value |
|---|---|
| Attribution line | Powered by Coingecko API |
| Attribution link | https://www.coingecko.com/en/api/ |

- Placement: directly under the "Prices used" block that closes the "Policy" group; the runway, single-asset, pool-impact and hedge-band values above it use the same Coingecko prices and pool data.
- Form: the line as a link with the ↗ glyph; no logo (the G-CG1 file: "text line suffices" on the policy screen). One attribution on the screen.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Policy" title | `type.title` | 1 | | |
| Version | `type.mono` | 1 | | |
| Breach summary line | `type.label` | 1 | tabular | |
| Placards | `type.placard` | 1 | | |
| Rule name | `type.label` | 1 | | |
| Current value | `type.body` | 1 | tabular | |
| Limit | `type.caption` | 1 | tabular | "min", "max" first |
| Tags | `type.tag` | 1 | | |
| Version card values | `type.body`; hash and key `type.mono` | 1 each | | copy |
| Field inputs | `type.body` (16 px on web phones) | 1 | tabular | unit after the input |
| Attribution line | `type.caption`, link underlined | 1 | | |

## Data

- `usePolicy` → `Policy` (fields, version, hash, signedBy); `POLICY_RULES` and `parseRule` for names, units and the On-chain split.
- `PolicyEvaluation[]` from POL-01 for current, limit and state.
- `useSquadron` → `SquadronSnapshot` for the on-chain rows.
- `policySigningMessage` for the S11 message signature.
- `usePrices` and `usePools` for "Prices used"; the liquidity value from the risk helpers (RISK tasks).
- `MarketData.attribution` for the line and link at run time; it equals the table above.

## States to render

Two breaches, all rules hold, no policy yet (empty: "No policy", "Set the rules the agent follows.", "Create policy"), edit mode, a field error, signing (S11), signed, agent on an older version, wrong agent permission (on-chain stop row), loading, 320 px, font scale 1.3.

## Motion

Shared tables. Edit mode swaps values for fields in place with no animation (same row heights). After a re-evaluation, a row whose state changed swaps its glyph with the change tint.

## On-screen words

- Head: "Policy", "v3", "Edit policy", "Export JSON", "Cancel", "Sign policy", "Policy v4 signed".
- Summary: "2 breaches", "1 breach", "All rules hold", "Checked 14:02", "Breach".
- Policy rows: "Monthly spend", "$40.00", "Runway", "8.0 months", "min 6 months", "Single asset", "SOL 81%", "max 60%", "Price tolerance", "max 0.50%", "Price sources apart", "max 1.00%", "Pool impact", "Hedge band", "SOL 35% hedged", "50% to 65%", "Leverage", "1.2x", "max 2.0x", "Agent may propose", "Yes", "No", "Proposals per day", "1 today", "max 3".
- On-chain rows: "On-chain", "Threshold", "2 of 3", "Time lock", "60 s", "Agent permission", "Propose only", "Can vote", "Can execute", "Spending limits", "None".
- Version card: "Version 3", "Hash", "Signed by", "Desk wallet", "Signed 3 Dec 14:02", "Agent reads v3", "Agent reads v2", "Copy".
- Prices used: "Prices used", "SOL $130.05", "Coingecko 12 s", "Pool $4,210,000", "Mark value", "Liquidity value", "−18.4%".
- Attribution: "Powered by Coingecko API".
- Empty and errors: "No policy", "Set the rules the agent follows.", "Create policy", "Enter a number from 0 to 100.", "Min is above max.", "Could not read the policy.", "Try again".

## Test ids

`s23`, `s23-version`, `s23-edit`, `s23-export`, `s23-sign`, `s23-cancel`, `s23-summary`, `s23-rule-<ruleId>`, `s23-rule-<ruleId>-<subject>`, `s23-group-policy`, `s23-group-onchain`, `s23-prices`, `s23-attribution`, `s23-hash`, `s23-agent-version`, `s23-field-<field>`.

## Renders

`S23-1280-day-default.png`, `S23-1280-night-default.png`, `S23-390-day-default.png`, `S23-390-night-default.png`, `S23-390-day-all-hold.png`, `S23-390-day-empty.png`, `S23-1280-day-edit.png`, `S23-390-day-edit-error.png`, `S23-390-day-signed.png`, `S23-390-day-agent-old.png`, `S23-a360-day-default.png`, `S23-320-day-default.png`, `S23-390-day-scale130.png`.

## Open decisions

1. **Breach order.** Options: rules in the fixed order with breaches marked; breaches moved to the top. Recommendation: fixed order with the summary bar at the top and a tap on it scrolling to the first breach, so a rule never changes place between visits.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles", "Attribution" and "Renders" of this file unchanged.
