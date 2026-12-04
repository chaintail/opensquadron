# S08 Swap

Apps: web desktop and web 390 (P0, Cut 2). Not on Android or iOS. Builder: WEB-15 (`apps/web/src/features/swap/`), on the swap builder SWP-01 and the market checks INT-02.

## Design intent

1. A signer proposes a swap from a vault and sees, before creating it, the least the vault can receive and how far that sits under the market.
2. First: what goes out and what comes in; then "Minimum received" against the market price; then the route and the pool depth.
3. The primary action is "Create proposal". There is no "Create and approve" here: a swap is checked by the other signers with the intelligence panel first.
4. Never create a swap whose minimum sits under the market by more than the squadron's tolerance without the Stop verdict on screen, and never show a minimum without its unit.
5. It should feel like a currency slip at a bank counter: two amounts, one rate, the worst case printed in bold.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Columns | split | 58% form and 42% check card (sticky) | 1 column | 2% | gap `space.6` |
| "You sell" amount | text size | `type.display` smaller step | `type.display` smaller step | none | tabular |
| "You sell" amount | top edge, fraction of window height | ≤ 0.30 | ≤ 0.28 | 0.01 | |
| "Minimum received" row | top edge, fraction of window height | ≤ 0.55 (check card) | ≤ 0.62 | 0.01 | `type.figure` |
| "Minimum received" row | visible without scrolling once an amount is entered | yes | yes | none | |
| Flip button | size | `layout.iconButton`, hit area `layout.touchTarget` | same | 0 | between the two amount cards |
| Slippage options | segments | 0.10%, 0.50%, 1.00%, 2.00%, each ≥ 44 px wide | same | 0 | `layout.controlHeightSmall` |
| Check card rows | count | 5 (market price, minimum received, gap, pool depth, route) | 5 | none | |
| Verdict chip | anchor | first row of the check card | first row of the check card | 0 | verdict chip |
| Create button | anchor | bottom of the check card | dock above the bottom inset | 0 | `layout.controlHeight` |
| Quote refresh | interval | 15 s while the screen is open | 15 s | none | |
| Quote to values | layout shift when a new quote lands | 0 px | 0 px | 0 | |
| Filled buttons | count | 1 | 1 | none | |

## Must not change

- The decoded title of the created proposal reads through the wording table: "Swap 1.0000 SOL for USDC", lines "Sell 1.0000 SOL", "Get at least 127.53 USDC", "Route: Orca".
- The vault selector, asset picker and quick amounts of S07.
- The verdict chip, reading chip and spread mark of this folder's README.

## Layout structure

### Desktop 1280

- Head: title "Swap".
- **Left column** (58%):
  - "From" vault selector ("Vault 0").
  - **You sell** card: asset picker (logo, symbol, balance "SOL 1.9976"), large amount input with the unit after it, USD value under it ("$130.00"), quick buttons "25%", "50%", "Max".
  - Flip button (↑↓ glyph) centred between the two cards, overlapping both edges by half its size.
  - **You get** card: asset picker, the quoted amount in `type.display` smaller step, muted, not editable ("about 129.87 USDC"); under it the rate "1 SOL = 129.87 USDC" in `type.caption`.
  - **Slippage** segmented control: "0.10%", "0.50%", "1.00%", "2.00%". Default 0.50%. Above 0.50% the selected segment takes the review wash.
- **Right column** (42%, sticky): the **Check** card.
  1. Verdict chip and one line: "Pass", "Review" or "Stop" with the gap ("1.9% under market").
  2. "Market price": the CMC reading "$130.00" with its reading chip, and the Coingecko reading under it in `type.caption` with its chip; spread mark when they disagree.
  3. "Minimum received": "127.53 USDC" in `type.figure`, bold. Under it "−1.9% to market" in the verdict colour and "Tolerance 0.50%" in `type.caption`.
  4. "Pool depth": the deepest pool's reserve "$4,210,000" and "Trade 0.003% of pool".
  5. "Route": DEX names in order, "Orca", or "Orca → Raydium"; `type.body`, 1 line, wraps only at an arrow.
  - Then "Simulated as vault" or "Not simulated", the attribution row (line form) when a Coingecko reading is shown in the card, then "Create proposal" (filled) and the key line "Signs with Solflare, key 5Fq2…Wd8K".
- After creation: toast "Proposal #5 created"; S10 of the proposal opens.

### Web 390

- Back bar "Swap". One column: From, You sell, flip, You get, Slippage, Check card. The dock holds "Create proposal" and the key line; the verdict chip and "Minimum received" repeat in the dock's top row ("Stop" chip and "127.53 USDC min") so the worst case is visible while the form scrolls.

### States of the check card

| State | Verdict chip | Create button |
|---|---|---|
| Gap inside tolerance, pool deep | Pass | "Create proposal" |
| Gap inside tolerance, trade above 1% of pool, or providers apart | Review | "Create proposal" |
| Gap above tolerance | Stop | "Create proposal anyway" (filled stop) under the acknowledgement gate "I read the warning above" |
| No route | none | disabled; message "No route for this pair." |
| Route through a DEX outside the allow-list | Stop | disabled; message "Route uses a DEX we do not check." |
| Quote older than 30 s | Review | disabled until "Refresh quote" (↻) returns |
| Not simulated | Review | disabled; "Simulate again" |

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Swap" | `type.title` | 1 | | |
| Card and field labels | `type.placard` | 1 | | |
| Sell amount | `type.display` smaller step | 1 | tabular | unit in `type.label` |
| Get amount | `type.display` smaller step, `color.text.muted` | 1 | tabular | "about" in `type.label` |
| Rate | `type.caption` | 1 | tabular | |
| Slippage segments | `type.label` | 1 | tabular | |
| Check row labels | `type.label` | 1 | | |
| Check row values | `type.body`, right-aligned | 1 | tabular | |
| Minimum received value | `type.figure` | 1 | tabular | never wraps; unit kept with number |
| Gap line | `type.label` in verdict colour | 1 | tabular | true minus sign |
| Route | `type.body` | 2 at 320 px | | breaks only after an arrow |
| Messages | `type.caption` | 1 | | |

## Data

- `ValuedBalance`, `AssetRef` for the pickers and balances.
- `DecodedAction` of kind `swap` (`sellAmount`, `minBuyAmount`, `route`) for the preview and the created title.
- `usePrices` for `Reading<Exact>` per provider; `usePools` for `PoolLiquidity` (reserve and source).
- `Finding` from the market checks (INT-02) for the verdict, gap and pool share; `SimulationCheck` for the simulation tag.
- Tolerance from `Policy.maxExecutionDiscountBps` when a policy exists, otherwise the Cut 2 squadron tolerance set in S18.

## States to render

Empty form, filled Pass, filled Review (trade above 1% of pool), filled Stop with the gate unchecked and checked, providers apart (spread mark), no route, DEX outside the allow-list, quote old, not simulated, creating, created, 320 px, font scale 1.3.

## Motion

Shared tables. The quoted amount and the check rows update in place when a new quote lands, with the change tint on values that moved; nothing animates while the person types. The flip swaps the two cards' contents instantly; the flip glyph turns 180° over `motion.fastMs`.

## On-screen words

- Head and fields: "Swap", "From", "Vault 0", "You sell", "You get", "about", "25%", "50%", "Max", "1 SOL = 129.87 USDC", "Slippage", "0.10%", "0.50%", "1.00%", "2.00%".
- Check card: "Check", "Pass", "Review", "Stop", "1.9% under market", "0.1% under market", "Market price", "CMC 8 s", "Coingecko 12 s", "Minimum received", "127.53 USDC", "−1.9% to market", "Tolerance 0.50%", "Pool depth", "$4,210,000", "Trade 0.003% of pool", "Trade 2.4% of pool", "Route", "Orca", "Simulated as vault", "Not simulated", "Simulate again", "Powered by Coingecko API".
- Actions: "Create proposal", "Create proposal anyway", "I read the warning above", "Refresh quote", "Signs with Solflare, key 5Fq2…Wd8K", "Proposal #5 created", "127.53 USDC min".
- Messages: "More than Vault 0 holds.", "Enter an amount above 0.", "Pick two different assets.", "No route for this pair.", "Route uses a DEX we do not check.", "Quote is 30 s old."

## Test ids

`s08`, `s08-vault`, `s08-sell-asset`, `s08-sell-amount`, `s08-quick-25`, `s08-quick-50`, `s08-quick-max`, `s08-flip`, `s08-buy-asset`, `s08-buy-amount`, `s08-rate`, `s08-slippage-10`, `s08-slippage-50`, `s08-slippage-100`, `s08-slippage-200`, `s08-verdict`, `s08-market-price`, `s08-min-received`, `s08-gap`, `s08-pool-depth`, `s08-route`, `s08-sim-tag`, `s08-attribution`, `s08-ack`, `s08-create`, `s08-refresh`.

## Renders

`S08-1280-day-default.png`, `S08-1280-night-default.png`, `S08-390-day-default.png`, `S08-390-night-default.png`, `S08-390-day-pass.png`, `S08-390-day-review.png`, `S08-390-day-stop.png`, `S08-390-day-stop-ack.png`, `S08-390-day-spread.png`, `S08-390-day-no-route.png`, `S08-390-day-dex-refused.png`, `S08-390-day-quote-old.png`, `S08-390-day-not-simulated.png`, `S08-1280-day-stop.png`, `S08-320-day-stop.png`, `S08-390-day-scale130.png`.

## Open decisions

1. **Default slippage.** Options: 0.50% (the plan's default tolerance); 1.00%. Recommendation: 0.50%, equal to the default tolerance, so a default swap never starts in Stop.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
