# Demo ledger

Every on-chain action of the three cuts, in order, for the rehearsal squadron and for the demo squadron. Each row gives the action, who signs, the amounts, the fees and rent, and the vault balances before and after. The video scripts L-02a, L-02b and L-02c take every amount from this file; QA-04, QA-07a and QA-12 compare chain balances with it.

Vault means vault 0 of the squadron. Each cell reads `before to after`, or `value (no change)`. The last column shows the hedge ratio after the row (open short divided by SOL held) and the net SOL exposure after the row (SOL held minus open short, in SOL).

## Script amounts to change

| Where | The script says | What the vaults can do | Change to |
|---|---|---|---|
| Cut 1, 0:00 to 0:07 alert | "Hedge #14" | The demo squadron is created for the demo, so the video hedge is its first proposal (row D-02, index #1). Index 14 is not reached before the Cut 1 recording. | "Hedge #1", or read the index from the proposal on screen |
| Cut 1, 0:52 to 0:60 note | Percolator portfolio card with "owner: vault PDA" | No row puts Percolator funds in the demo vault. The only Percolator rows are rehearsal rows R-04 to R-06, 3 USDC, run only when a close path exists | Show the card from the rehearsal squadron and name it as the rehearsal squadron; no card on the demo vault |
| Cut 2, closing note | "If the long-tail token is in the vault by then, the same beat uses a real thin-pool sale" | The demo vault buys its long-tail position at row D-10 (by Fri 2026-12-11), after the Cut 2 submission (Wed 2026-12-09). The rehearsal vault gets it at R-15, F-06d | Cut 2 uses the SOL to USDC swap of 0.50 SOL on the demo squadron (0.12 SOL on the rehearsal squadron); the thin-pool variant is dropped from Cut 2 |
| Cut 2, 0:38 to 0:50 | "Hedge proposal: frozen limit price against the CMC reference" | The hedge proposal that exists in Cut 2 is the resize after the swap: decrease the short from 1.00 to 0.75 SOL, size change $32.50 (row D-07) | Show D-07 and quote 0.25 SOL and $32.50 |
| Cut 2, 0:38 to 0:50 | "Transfer proposal: new recipient, large share of treasury, Review" | Sent amount that fits and stays a large share: 40.00 USDC on the demo vault (12.5% of NAV, 49% of free USDC), 10.00 USDC on the rehearsal vault (11.3% of NAV). Neither executes | Use 40.00 USDC (demo) and 10.00 USDC (rehearsal) |
| Cut 3, 0:45 to 0:60 | "Pay the contractor 5 USDC" | Fits: the vault holds 64.38 USDC free before it (row D-18) | No change |
| Cut 3, 0:20 to 0:30 | "3 tranches" of the long-tail sale | Fits: 245.0 LT bought for 25.00 USDC, three tranches of 81.7 LT, about 8.17 USDC each at the sizing price | No change |

No other video line names an amount. Everything the scripts show (SOL swapped, USDC sent, hedge size, collateral, tranche size) is a row below.

## Owner steps the demo rows need

Section 7 names a demo-squadron sitting for rows D-01 (O-06), D-02 to D-04 (O-09b), D-10 (O-06b) and D-12 to D-17 (O-17). Rows D-05 to D-09 (the Cut 2 swap, resize, review transfer and pending Stop swap) and D-18 (the contractor payment) have no owner step: each needs the owner's two keys. Until the Director adds a step, those rows run on the rehearsal squadron only and the Cut 2 clips come from there. D-10 spends 25.00 USDC and the demo vault holds only 16.34 USDC free before D-06 adds the swap proceeds, so without D-05 to D-09 the owner uses the second form of O-06b (buy and send the token from his own wallet); the check below covers that variant.

## Basis

| Item | Value used |
|---|---|
| SOL reference price | 130 USDC, held flat; every amount is in native units, so a price move changes the USD columns only |
| Long-tail token (LT) | Sizing price 0.10 USDC, quoted impact 2.0% on the buy and 0.8% per tranche on the sale; replace with the token G-LT1 chooses and rerun the check |
| Policy band (hedge band, SOL) | Hedge ratio 0% to 75%: never net short, net exposure never under 25% of holdings. The plan names the field, not the numbers; the demo and rehearsal policies must carry these |
| Standing short target | 50% of SOL held, in steps of 0.01 SOL; resized when the target moves by 0.05 SOL or more |
| Leverage cap | 3.0x; collateral is notional divided by 3.0, rounded up to 0.50 USDC. Collateral stays in the position on a resize, so leverage only falls |
| Pool-impact cap | 1.0% per swap; the long-tail sale is split into three tranches because one sale quotes 2.0% |
| Fees | Network fee 0.000055 SOL per transaction (5,000 lamports base plus 50,000 priority), paid by the signer. Jupiter 6 bps of the size change, taken from collateral. Swap loss 0.1% on SOL to USDC |
| Rent | Proposal accounts 0.0037 SOL, paid by the creator, held until the proposal is closed and then returned to vault 0. Jupiter position account 0.0024 SOL, paid by the vault once and reused. Jupiter request 0.005 SOL held between execute and fill. Token account 0.00204 SOL |
| Time lock | 60 s on both squadrons; threshold 2 |
| Prices at fill | Entry equals the reference price, so PnL is zero in every row; the keeper fill of each open and close lands inside 45 s |

## Rig funds (0.8 SOL and 50 USDC)

| Use | SOL | USDC | Returns |
|---|---|---|---|
| Rehearsal vault (row R-01) | 0.5000 | 25.00 | Stays in the squadron |
| Long-tail position for the rehearsal vault (F-06d) | 0.0020 token account rent | 10.00 | Stays in the vault |
| Voter wallets (V1 0.08, V2 0.04; they create proposals and pay rent) | 0.1200 | 0 | Rent returns to vault 0 when proposals close |
| R1 vault for gates G-J1, G-P1, G-X1b | 0.0300 | 11.00 | USDC and most SOL return after each gate |
| R2 and the test agent key | 0.0100 | 0 | Stays |
| Rig key reserve (squadron creation, token accounts, fees) | 0.1380 | 4.00 | Spent on rent and fees |
| Total | 0.8000 | 50.00 | |

G-P1 (3 USDC) and G-X1b (5 USDC) reuse the R1 vault's returned USDC after G-J1 closes, so the 11.00 is never needed twice at once.

## Rehearsal squadron

Voters V1 and V2 are the two hot keys; the agent key is Initiate-only. Rows marked "if the venue is live" run only when the venue rule allows; the check passes with and without them (without them the vault holds 0.0100 SOL more and the later resize target is 0.19 SOL instead of 0.18). Signer wallets start at V1 0.0800 and V2 0.0400 SOL.

#### Funding (F-06b)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| R-01 | Rig key funds the rehearsal vault [F-06b] | Funding wallet signs two transfers (SOL, then USDC to the vault's USDC account) | +0.5000 SOL, +25.00 USDC | funder pays the vault USDC account rent 0.00204 | 0.0000 to 0.5000 | 0.000 to 25.000 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.5000 |

#### Cut 1 (QA-04)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| R-02 | Open the hedge (ratio 50%) [QA-04] (proposal #1) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock; Jupiter keeper fills | Short 0.25 SOL ($32.50); collateral 11.00 USDC; 2.95x; open fee 0.0195 USDC from collateral | Voter 1 0.003755; Voter 2 0.000110; vault 0.00240 (Jupiter position account); request rent 0.005 held and refunded at fill | 0.5000 to 0.4976 | 25.000 to 14.000 | 0.0 (no change) | 0.00 / 0.00 to 0.25 / 10.98 | 50.2%, 0.2476 |
| R-03 | Close the whole hedge [QA-04] (proposal #2) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock; Jupiter keeper fills | Close the whole short ($32.50); close fee 0.0195 USDC; collateral back 10.9610 USDC | Voter 1 0.003755; Voter 2 0.000110; request rent 0.005 held and refunded at fill | 0.4976 (no change) | 14.000 to 24.961 | 0.0 (no change) | 0.25 / 10.98 to 0.00 / 0.00 | 0.0%, 0.4976 |
| R-04 | Percolator: open BTC short, qty 0.0001 BTC, 3 USDC collateral (runs only if a close path exists) [QA-04] (proposal #3) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | 3.00 USDC collateral; trade size 0.0001 BTC; no SOL exposure | Voter 1 0.003755; Voter 2 0.000110; vault 0.00768 (portfolio account, returned at CloseAccount) | 0.4976 to 0.4899 | 24.961 to 21.961 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4899 |
| R-05 | Percolator: close the BTC leg (if the venue is live) [QA-04] (proposal #4) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | Buy back 0.0001 BTC; fee about 0.02 USDC at the round trip | Voter 1 0.003755; Voter 2 0.000110 | 0.4899 (no change) | 21.961 (no change) | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4899 |
| R-06 | Percolator: withdraw the exact capital and close the portfolio account (if the venue is live) [QA-04] (proposal #5) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | Withdraw 2.98 USDC; portfolio account closed, rent returned | Voter 1 0.003755; Voter 2 0.000110 | 0.4899 to 0.4976 | 21.961 to 24.941 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4976 |
| R-07 | Phoenix: deposit 5 USDC (runs only if the vault is accepted as authority) [QA-04] (proposal #6) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | 5.00 USDC deposit | Voter 1 0.003755; Voter 2 0.000110; vault 0.01000 (trader account rent budget; exact figure from the venue gate) | 0.4976 to 0.4876 | 24.941 to 19.941 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4876 |
| R-08 | Phoenix: sell 0.01 SOL, then buy it back reduce-only (if the venue is live) [QA-04] (proposal #7) | Voter 1 creates and approves; Voter 2 approves, then executes; two orders | 0.01 SOL short at most; fees about 0.01 USDC | Voter 1 0.003755; Voter 2 0.000110 | 0.4876 (no change) | 19.941 to 19.931 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4876 |
| R-09 | Phoenix: withdraw the deposit (if the venue is live) [QA-04] (proposal #8) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | Withdraw 4.99 USDC | Voter 1 0.003755; Voter 2 0.000110 | 0.4876 (no change) | 19.931 to 24.931 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 0.4876 |
| R-10 | Open the standing short [QA-04] (proposal #9) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock; Jupiter keeper fills | Short 0.25 SOL ($32.50); collateral 11.00 USDC; 2.95x; open fee 0.0195 USDC from collateral | Voter 1 0.003755; Voter 2 0.000110; request rent 0.005 held and refunded at fill | 0.4876 (no change) | 24.931 to 13.931 | 0.0 (no change) | 0.00 / 0.00 to 0.25 / 10.98 | 51.3%, 0.2376 |

#### Cut 2 (WEB-26)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| R-11 | Swap 0.12 SOL to USDC, first proposal (2% slippage setting) [WEB-26] (proposal #10) | Voter 1 creates; Voter 2 rejects. Nothing executes | Swap 0.12 SOL to USDC; reference 15.60 USDC; minimum received 15.304 USDC (1.9% under reference); verdict Stop | Voter 1 0.003755; Voter 2 0.000055 | 0.4876 (no change) | 13.931 (no change) | 0.0 (no change) | 0.25 / 10.98 (no change) | 51.3%, 0.2376 |
| R-12 | Swap 0.12 SOL to USDC, re-proposed [WEB-26] (proposal #11) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | Swap 0.12 SOL to 15.584 USDC (reference 15.60, minimum received 0.1% under); verdict Pass | Voter 1 0.003755; Voter 2 0.000110; temporary wrapped-SOL account 0.00204 refunded in the same transaction | 0.4876 to 0.3676 | 13.931 to 29.515 | 0.0 (no change) | 0.25 / 10.98 (no change) | 68.0%, 0.1176 |
| R-13 | After the swap: resize the standing short to 0.18 SOL (50% of holdings) [WEB-26] (proposal #12) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 0.25 to 0.18 SOL (size change $9.10); collateral change 0; fee 0.0055 USDC from collateral; leverage 2.13x | Voter 1 0.003755; Voter 2 0.000110; request rent 0.005 held and refunded at fill | 0.3676 (no change) | 29.515 (no change) | 0.0 (no change) | 0.25 / 10.98 to 0.18 / 10.98 | 49.0%, 0.1876 |
| R-14 | Transfer to a new recipient, shown with verdict Review [WEB-26] (proposal #13) | Voter 1 creates; Voter 2 rejects. Nothing executes | Send 10.00 USDC to a new address; 11.3% of NAV; verdict Review | Voter 1 0.003755; Voter 2 0.000055 | 0.3676 (no change) | 29.515 (no change) | 0.0 (no change) | 0.18 / 10.98 (no change) | 49.0%, 0.1876 |

#### Cut 3 (WEB-27, QA-07a)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| R-15 | Long-tail position arrives [F-06d] | Sender swaps on its own account, then sends the tokens to the vault | Sender spends 10.00 USDC; vault receives 98.0 LT (quoted impact 2.0%) | sender pays the vault token account rent 0.00204; vault none | 0.3676 (no change) | 29.515 (no change) | 0.0 to 98.0 | 0.18 / 10.98 (no change) | 49.0%, 0.1876 |
| R-16 | Fund the agent's rent float: 0.05 SOL to the agent key [QA-07a] (proposal #14) | Voter 1 creates and approves; Voter 2 approves, then executes after the 60 s lock | Send 0.05 SOL to the agent key | Voter 1 0.003755; Voter 2 0.000110 | 0.3676 to 0.3176 | 29.515 (no change) | 98.0 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-17 | After the float transfer: planner recomputes the standing short [QA-07a] | No transaction | Target 0.16 SOL against open 0.18 SOL; difference 0.0200 SOL is under the 0.05 SOL resize step, so no proposal | none | 0.3176 (no change) | 29.515 (no change) | 98.0 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-18 | Agent key tries to approve and to execute a pending proposal (proof of the refusals) [QA-07a] | Agent key signs both, sent with preflight off; both fail with Squads `Unauthorized` | No amount moves | Agent key 0.000110 | 0.3176 (no change) | 29.515 (no change) | 98.0 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-19 | Agent proposal: sell tranche 1 of 3 of the long-tail token [QA-07a] (proposal #15) | Agent key creates (memo agent:<runId>); Voter 1 and Voter 2 approve; Voter 2 executes after the 60 s lock | Sell 32.7 LT for 3.241 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; Voter 1 0.000055; Voter 2 0.000110; agent pays from its float | 0.3176 (no change) | 29.515 to 32.756 | 98.0 to 65.3 | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-20 | After the swap: planner recomputes the standing short [QA-07a] | No transaction | Target 0.16 SOL against open 0.18 SOL; difference 0.0200 SOL is under the 0.05 SOL resize step, so no proposal | none | 0.3176 (no change) | 32.756 (no change) | 65.3 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-21 | Agent proposal: sell tranche 2 of 3, left Pending [QA-07a] (proposal #16) | Agent key creates (memo agent:<runId>); stays Pending | Sell 32.7 LT for 3.241 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; agent pays from its float | 0.3176 (no change) | 32.756 (no change) | 65.3 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |
| R-22 | Pay the contractor 5 USDC (ChatGPT draft card) [WEB-27] (proposal #17) | Voter 2 creates and approves; Voter 1 approves, then executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Voter 2 0.003755; Voter 1 0.000110 | 0.3176 (no change) | 32.756 to 27.756 | 65.3 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |

Signer wallets at the end: V1 0.0273 SOL, V2 0.0347 SOL, agent key 0.0424 SOL.

## Demo squadron

Voters are the Desktop wallet and the Seeker key, 0.0500 SOL each (O-06); the agent key is Initiate-only and a member from creation. The standing short opens at D-04, is resized at D-07 and D-13, and stays open through the judging windows.

#### Funding (O-06, by Mon 2026-12-07)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-01 | Owner funds the demo vault [O-06] | Funding wallet signs two transfers (SOL, then USDC to the vault's USDC account) | +2.0000 SOL, +60.00 USDC | funder pays the vault USDC account rent 0.00204 | 0.0000 to 2.0000 | 0.000 to 60.000 | 0.0 (no change) | 0.00 / 0.00 (no change) | 0.0%, 2.0000 |

#### Cut 1 (sitting O-09b, Tue 2026-12-08)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-02 | Open the hedge shown in the video (ratio 50%) [O-09b] (proposal #1) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Short 1.00 SOL ($130.00); collateral 43.50 USDC; 2.99x; open fee 0.0780 USDC from collateral | Desktop wallet 0.003755; Seeker key 0.000110; vault 0.00240 (Jupiter position account); request rent 0.005 held and refunded at fill | 2.0000 to 1.9976 | 60.000 to 16.500 | 0.0 (no change) | 0.00 / 0.00 to 1.00 / 43.42 | 50.1%, 0.9976 |
| D-03 | Close the whole hedge (the close step of the proof run) [O-09b] (proposal #2) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Close the whole short ($130.00); close fee 0.0780 USDC; collateral back 43.3440 USDC | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.9976 (no change) | 16.500 to 59.844 | 0.0 (no change) | 1.00 / 43.42 to 0.00 / 0.00 | 0.0%, 1.9976 |
| D-04 | Open the standing short (left open through the judging windows) [O-09b] (proposal #3) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Short 1.00 SOL ($130.00); collateral 43.50 USDC; 2.99x; open fee 0.0780 USDC from collateral | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.9976 (no change) | 59.844 to 16.344 | 0.0 (no change) | 0.00 / 0.00 to 1.00 / 43.42 | 50.1%, 0.9976 |

#### Cut 2 (Wed 2026-12-09)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-05 | Swap 0.50 SOL to USDC, first proposal (2% slippage setting) [no section 7 step] (proposal #4) | Desktop wallet creates; Seeker key rejects. Nothing executes | Swap 0.50 SOL to USDC; reference 65.00 USDC; minimum received 63.765 USDC (1.9% under reference); verdict Stop | Desktop wallet 0.003755; Seeker key 0.000055 | 1.9976 (no change) | 16.344 (no change) | 0.0 (no change) | 1.00 / 43.42 (no change) | 50.1%, 0.9976 |
| D-06 | Swap 0.50 SOL to USDC, re-proposed [no section 7 step] (proposal #5) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock | Swap 0.50 SOL to 64.935 USDC (reference 65.00, minimum received 0.1% under); verdict Pass | Desktop wallet 0.003755; Seeker key 0.000110; temporary wrapped-SOL account 0.00204 refunded in the same transaction | 1.9976 to 1.4976 | 16.344 to 81.279 | 0.0 (no change) | 1.00 / 43.42 (no change) | 66.8%, 0.4976 |
| D-07 | After the swap: resize the standing short to 0.75 SOL (50% of holdings) [no section 7 step] (proposal #6) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 1.00 to 0.75 SOL (size change $32.50); collateral change 0; fee 0.0195 USDC from collateral; leverage 2.25x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 1.00 / 43.42 to 0.75 / 43.40 | 50.1%, 0.7476 |
| D-08 | Transfer to a new recipient, shown with verdict Review [no section 7 step] (proposal #7) | Desktop wallet creates; Seeker key rejects. Nothing executes | Send 40.00 USDC to a new address; 12.5% of NAV; verdict Review | Desktop wallet 0.003755; Seeker key 0.000055 | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7476 |
| D-09 | Swap 0.30 SOL to USDC at a 2% slippage setting, left for the judging windows (Stop) [no section 7 step] (proposal #8) | Desktop wallet creates; stays Pending | Swap 0.30 SOL to USDC; minimum received 1.9% under reference; verdict Stop; not executed | Desktop wallet 0.003755 | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7476 |

#### Cut 3 (Fri 2026-12-11 to Tue 2026-12-15)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-10 | Buy the long-tail token with 25 USDC (app drafts the swap) [O-06b] (proposal #9) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Swap 25.00 USDC to 245.0 LT (quoted impact 2.0%) | Seeker key 0.003755; Desktop wallet 0.000110; vault 0.00204 (new token account for LT) | 1.4976 to 1.4956 | 81.279 to 56.279 | 0.0 to 245.0 | 0.75 / 43.40 (no change) | 50.1%, 0.7456 |
| D-11 | After the swap: planner recomputes the standing short [O-06b] | No transaction | Target 0.75 SOL against open 0.75 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.4956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7456 |
| D-12 | Fund the agent's rent float: 0.10 SOL to the agent key [O-17] (proposal #10) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Send 0.10 SOL to the agent key | Seeker key 0.003755; Desktop wallet 0.000110 | 1.4956 to 1.3956 | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 (no change) | 53.7%, 0.6456 |
| D-13 | After the float transfer: resize the standing short to 0.70 SOL (50% of holdings) [O-17] (proposal #11) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 0.75 to 0.70 SOL (size change $6.50); collateral change 0; fee 0.0039 USDC from collateral; leverage 2.10x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.3956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 to 0.70 / 43.40 | 50.2%, 0.6956 |
| D-14 | Agent key tries to approve and to execute a pending proposal (proof of the refusals) [O-17] | Agent key signs both, sent with preflight off; both fail with Squads `Unauthorized` | No amount moves | Agent key 0.000110 | 1.3956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-15 | Agent proposal: sell tranche 1 of 3 of the long-tail token [O-17] (proposal #12) | Agent key creates (memo agent:<runId>); Desktop wallet and Seeker key approve; Seeker key executes after the 60 s lock | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; Desktop wallet 0.000055; Seeker key 0.000110; agent pays from its float | 1.3956 (no change) | 56.279 to 64.380 | 245.0 to 163.3 | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-16 | After the swap: planner recomputes the standing short [O-17] | No transaction | Target 0.70 SOL against open 0.70 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.3956 (no change) | 64.380 (no change) | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-17 | Agent proposal: sell tranche 2 of 3, left Pending for the judging windows [O-17] (proposal #13) | Agent key creates (memo agent:<runId>); stays Pending | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; agent pays from its float | 1.3956 (no change) | 64.380 (no change) | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-18 | Pay the contractor 5 USDC (ChatGPT draft card) [no section 7 step] (proposal #14) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Seeker key 0.003755; Desktop wallet 0.000110 | 1.3956 (no change) | 64.380 to 59.380 | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |

Signer wallets at the end: Desktop wallet 0.0158 SOL, Seeker key 0.0379 SOL, agent key 0.0924 SOL. The Desktop wallet creates most proposals, so it is the one to top up before upkeep (L-07) creates anything more.

## End state

| Squadron | SOL | USDC free | LT | Open short | Position collateral | Hedge ratio | Net SOL exposure | NAV at reference |
|---|---|---|---|---|---|---|---|---|
| Rehearsal | 0.3176 | 27.756 | 65.3 | 0.18 SOL | 10.975 USDC | 56.7% | 0.1376 SOL | 86.55 USDC |
| Demo | 1.3956 | 59.380 | 163.3 | 0.70 SOL | 43.399 USDC | 50.2% | 0.6956 SOL | 300.54 USDC |

Demo standing short during the judging windows: 0.70 SOL ($91.00) on 43.40 USDC of collateral, 2.10x at the start. A reserve of 4.00 USDC covers borrow fees at the rate ceiling to 25 Dec, which gives 2.31x and a liquidation about 42% above the entry price (the app computes the exact figure). The pending Stop swap of 0.30 SOL, if it were ever executed, would leave a hedge ratio of 63.9%, inside the band.

Long-tail position on the demo vault: 8.0% of NAV before tranche 1 and 5.3% after (NAV 305.60 and 305.54 USDC at mark). A single-asset cap set between those two figures shows a breach before the agent proposal and a pass after tranche 1. On the rehearsal vault the figures are 10.7% and 7.1%. The second breach on the Cut 3 policy screen is not a hedge-band breach, because the band holds at every row; the policy fixture chooses it (for example the runway floor).

Proposal rent held in proposal accounts at the end: 14 proposals x 0.0037 SOL on the demo squadron, 17 on the rehearsal squadron; it returns to vault 0 when they are closed, and nothing in this ledger depends on it.

## Check

A script rebuilds both ledgers from the actions above and checks every row. Rules: (1) the vault balance before each row covers its outflow, including the temporary rent and the token account; (2) each row starts where the previous row ended; (3) hedge ratio stays between 0% and 75% and the short never exceeds SOL held, after every row; (4) leverage stays under 3.0x; (5) after every swap that executes, the next row resizes the short to 50% of SOL held or records a difference under 0.05 SOL; (6) at the settled rows the band also holds with the SOL price 20% lower and 25% higher, and the position keeps margin; (7) each signer wallet stays above 0.005 SOL; (8) a pending proposal, if executed, fits the balance and the band.

| Ledger | Rows | Swaps | Resized after swap | Result |
|---|---|---|---|---|
| Rehearsal with venue rows | 22 | 2 | 1 | pass |
| Rehearsal without venue rows | 16 | 2 | 1 | pass |
| Demo | 18 | 3 | 1 | pass |
| Demo without the Cut 2 rows D-05 to D-09 | 12 | 1 | 0 | pass |

Between a swap and its resize the hedge ratio reaches 66.8% on the demo vault and 68.0% on the rehearsal vault at the reference price, under the 75% ceiling; the resize row follows at once.
