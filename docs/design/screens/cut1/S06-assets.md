# S06 Assets

Apps: web desktop, web 390, Android. Builders: WEB-05 (`apps/web/src/features/assets/`), A-08 (`feature/assets/`).

## Design intent

1. A signer sees what each vault holds, at what price, from which source, and how to receive more.
2. First: the vault selector and the holdings list, vault holdings and venue equity in separate groups.
3. The primary action is "Receive" (shows the vault address and QR); "Send" opens S07 on web.
4. Never show a price without its source and age, and never truncate an amount.
5. It should read like a ledger page: aligned columns, quiet rules, each number with its unit.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Vault selector | top edge, fraction of window height | ≤ 0.18 | ≤ 0.16 | ≤ 0.16 | 0.01 | segmented control |
| First asset row | top edge, fraction of window height | ≤ 0.30 | ≤ 0.34 | ≤ 0.36 | 0.01 | |
| Table columns | desktop | asset, amount, price with chip, value, share | 2-line rows | 2-line rows | none | |
| Asset row | height | ≥ 52 px | ≥ 60 px | ≥ 64 dp | 0 | |
| Asset logo | size | 24 px | 28 px | 28 dp | 0 | outline inside the edge |
| Amount and value | lines | 1, never truncated at 320 px and font scale 1.3 | 1 | 1 | none | tabular |
| Number columns | alignment | right, shared decimal edge | right | right | 0 | |
| Receive QR | size | 200 px | 0.6 of window width | 0.6 | 0.02 | `color.surface.raised` quiet zone |

## Must not change

- The vault selector of S05.
- Source chips of README.

## Layout structure

### Desktop 1280

- Head: title "Assets"; trailing: "Receive" (filled) and "Send" (outline).
- Vault selector (segmented): "All vaults", "Vault 0", "Vault 1" (names when set).
- **In vaults** group: table rows (logo, symbol and name, amount with unit, price with source chip, value, share bar with percent). Sorted by value.
- **At venues** group: one row per venue account (venue, account short key, equity, unrealised PnL); opens S19.
- Total row at the foot of each group in `type.label` bold.

### Web 390 and Android

- Head with title; "Receive" and "Send" as two equal buttons under it (Android: "Receive" only in Cut 1, Send is P1).
- Rows: line 1 logo, symbol, value on the trailing edge; line 2 amount with unit, price and chip, share on the trailing edge.
- **Receive** sheet: vault name, QR, full address in `type.mono` wrapped at 4-character groups, "Copy address", "Share", and the line "Send only Solana assets to this address."

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Assets" | `type.title` | 1 | | |
| Group headers | `type.placard` | 1 | | |
| Symbol | `type.label` | 1 | | |
| Name | `type.caption` | 1 | | ellipsize |
| Amount, value | `type.body` | 1 | tabular | |
| Price | `type.caption` | 1 | tabular | with chip |
| Share | `type.monoSmall` | 1 | tabular | |
| Address in sheet | `type.mono` | 3 | | grouped |

## Data

- `ValuedBalance[]` (`holder`, `vaultIndex`, `asset`, `amount`, `price` as `Reading`, `valueUsd`, `sharePct`).
- `SquadronSnapshot.vaults` for names and addresses.
- Venue rows from `PerpPosition` grouped by account.

## States to render

Default (Vault 0 with SOL and USDC; Jupiter account), All vaults, an unpriced token ("No price" in muted, value "—"), an old price (review chip), empty vault, receive sheet, loading, error, 320 px with a long amount, font scale 1.3.

## Motion

Shared table in README.

## On-screen words

"Assets", "Receive", "Send", "All vaults", "Vault 0", "Vault 1", "In vaults", "At venues", "Total", "SOL", "Solana", "USDC", "USD Coin", "1.9976 SOL", "59.84 USDC", "$130.00", "$1.00", "Pyth 4 s", "Pyth 2 min old", "No price", "—", "81.3%", "Jupiter Perps", "Equity", "Unrealised PnL", "Vault 0 address", "Copy address", "Share", "Send only Solana assets to this address.", "Copied", "This vault is empty", "Receive assets with the vault address.", "Could not read balances from either endpoint.", "Try again".

## Test ids

`s06`, `s06-vault-select`, `s06-row-<mint>`, `s06-row-<mint>-amount`, `s06-row-<mint>-price`, `s06-row-<mint>-value`, `s06-venue-<venue>`, `s06-receive`, `s06-receive-qr`, `s06-receive-copy`, `s06-send`, `s06-empty`.

## Renders

`S06-1280-day-default.png`, `S06-1280-night-default.png`, `S06-390-day-default.png`, `S06-390-night-default.png`, `S06-a360-day-default.png`, `S06-a412-night-default.png`, `S06-390-day-all.png`, `S06-390-day-unpriced.png`, `S06-390-day-receive.png`, `S06-390-day-empty.png`, `S06-390-day-loading.png`, `S06-320-day-long.png`, `S06-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
