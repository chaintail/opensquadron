# Demo ledger

Every on-chain action of the three cuts, in order, for the rehearsal squadron and for the demo squadron. Each row gives the action, who signs, the amounts, the fees and rent, and the vault balances before and after. The video scripts L-02a, L-02b and L-02c take every amount from this file; QA-04, QA-07a and QA-12 compare chain balances with it.

Vault means vault 0 of the squadron. Each cell reads `before to after`, or `value (no change)`. The last column shows the hedge ratio after the row (open short divided by SOL held) and the net SOL exposure after the row (SOL held minus open short, in SOL).

## Working policy values

The plan names a hedge band, a standing short and a leverage cap for the policy but gives no numbers. These are the working values for both squadrons. They are stated here once; every row below, the check script and the three video scripts use them, and the demo and rehearsal policies must carry them before the first proposal (L-06 for the demo squadron, F-06b for the rehearsal squadron).

| Setting | Value |
|---|---|
| Hedge ratio band | 0% to 75% (open short divided by SOL held): never net short, net exposure never under 25% of holdings |
| Standing short target | 50% of SOL held, in steps of 0.01 SOL; resized when the target moves 0.05 SOL or more away from the open short |
| Leverage cap | 3.0x (short notional divided by collateral, at the reference price) |
| Demo collateral | 43.50 USDC for the 1.00 SOL short (notional 130.00 divided by 3.0, rounded up to 0.50 USDC); the rehearsal short of 0.25 SOL takes 11.00 USDC by the same rule |

The check script reads these four lines from this file, so changing a value here changes the check. UNVERIFIED against the product: the plan's policy screen (section 1.3) lists the hedge band and the leverage cap as fields without defaults; if the Director sets other defaults, change the table and rerun `python3 docs/video/check_ledger.py`.

## Proposal numbers

This ledger is the source for every proposal number the videos show. A new squadron counts from #1, so the first hedge proposal on the demo squadron is row D-02, **#1** (the rehearsal squadron: R-02, #1), not #14. Each row action ends with its number. A number holds only when no other proposal is created on the squadron between two rows; the scripts read the index from the proposal on screen when a take differs.

| Where | Shows | Ledger |
|---|---|---|
| PLAN.md section 1, line 59 (section 1.1 table, row 0:00 to 0:07): alert "Hedge #14 · Short SOL-PERP · needs your approval" | #14 | D-02 is #1 (R-02 is #1). #14 is the number of D-18, the contractor payment (rehearsal R-22 is #17) |

No other line of PLAN.md section 1 (lines 23 to 157) shows a proposal number. Section 1 is not edited by this task.

| Squadron, variant | Proposal numbers in order |
|---|---|
| Demo (full) | D-02 #1, D-03 #2, D-04 #3, D-05 #4, D-06 #5, D-07 #6, D-08 #7, D-09 #8, D-10 #9, D-12 #10, D-13 #11, D-15 #12, D-17 #13, D-18 #14 |
| Demo, Cut 2 without swaps (rows N-05 to N-14) | D-02 to D-04 #1 to #3, N-05 #4, N-06 #5, N-08 #6, N-11 #7, N-13 #8, N-14 #9 |
| Demo, no Cut 2 sitting (rows M-05 to M-12) | D-02 to D-04 #1 to #3, M-06 #4, M-07 #5, M-09 #6, M-11 #7, M-12 #8 |
| Rehearsal (full) | R-02 #1 to R-10 #9, R-11 #10 to R-14 #13, R-16 #14, R-19 #15, R-21 #16, R-22 #17 |
| Rehearsal without venue rows | R-02 #1, R-03 #2, R-10 #3, R-11 #4 to R-14 #7, R-16 #8, R-19 #9, R-21 #10, R-22 #11 |

## Script amounts to change

| Where | The script says | What the vaults can do | Change to |
|---|---|---|---|
| Cut 1, 0:00 to 0:07 alert | "Hedge #14" | The demo squadron is created for the demo, so the video hedge is its first proposal (row D-02, index #1). Index 14 is not reached before the Cut 1 recording. | "Hedge #1", or read the index from the proposal on screen |
| Cut 1, 0:52 to 0:60 note | Percolator portfolio card with "owner: vault PDA" | No row puts Percolator funds in the demo vault. The only Percolator rows are rehearsal rows R-04 to R-06, 3 USDC, run only when a close path exists | Show the card from the rehearsal squadron and name it as the rehearsal squadron; no card on the demo vault |
| Cut 2, closing note | "If the long-tail token is in the vault by then, the same beat uses a real thin-pool sale" | The demo vault buys its long-tail position at row D-10 (by Fri 2026-12-11), after the Cut 2 submission (Wed 2026-12-09). The rehearsal vault gets it at R-15, F-06d | Cut 2 uses the SOL to USDC swap of 0.50 SOL on the demo squadron (0.12 SOL on the rehearsal squadron); the thin-pool variant is dropped from Cut 2 |
| Cut 2, 0:38 to 0:50 | "Hedge proposal: frozen limit price against the CMC reference" | The hedge proposal that exists in Cut 2 is the resize after the swap: decrease the short from 1.00 to 0.75 SOL, size change $32.50 (row D-07). Cut 2 without swaps (rows N-05 to N-06): the trim from 1.00 to 0.95 SOL, size change $6.50 (row N-05) | Show D-07 and quote 0.25 SOL and $32.50; without swaps show N-05 and quote 0.05 SOL and $6.50 |
| Cut 2, 0:38 to 0:50 | "Transfer proposal: new recipient, large share of treasury, Review" | Sent amount that fits and stays a large share: 40.00 USDC on the demo vault (12.5% of NAV, 49% of free USDC), 10.00 USDC on the rehearsal vault (11.3% of NAV). Neither executes | Use 40.00 USDC (demo) and 10.00 USDC (rehearsal). Without the swap the demo vault holds 16.344 USDC free, so 40.00 does not fit: row N-06 sends 10.00 USDC (3.1% of NAV, 61% of free USDC) |
| Cut 3, 0:45 to 0:60 | "Pay the contractor 5 USDC" | Fits: the vault holds 64.38 USDC free before it (row D-18); 24.445 USDC in the two variants (rows N-14, M-12). The proposal is created by the agent key through the ChatGPT press-and-hold (plan section 3.8), approved by two humans | No change to the amount; the signer changes (row D-18) |
| Cut 3, 0:20 to 0:30 | "3 tranches" of the long-tail sale | Fits: 245.0 LT bought for 25.00 USDC, three tranches of 81.7 LT, about 8.17 USDC each at the sizing price. The first form of the buy (D-10) spends 25.00 USDC of vault funds and needs the proceeds of D-06; see "Long-tail buy depends on the Cut 2 swap" | No change to the amounts; the demo vault gets the 245.0 LT by D-10 only when D-06 ran, otherwise by the second form (N-07, M-05) |

No other video line names an amount. Everything the scripts show (SOL swapped, USDC sent, hedge size, collateral, tranche size) is a row below.

## Owner steps the demo rows need

Section 7 names a demo-squadron sitting for every demo row once the two steps added by L-11b exist. O-22 and O-23 are new ids; the Director adds them to section 7 and `tasks.json` (done in the same change as this ledger).

| Rows | Owner step | Latest (ICT / ET) |
|---|---|---|
| D-01 | O-06 | Mon 2026-12-07 10:00 / Sun 22:00 |
| D-02 to D-04 | O-09b | Tue 2026-12-08 14:00 / Tue 02:00 |
| D-05 to D-09 (swap form), or N-05 and N-06 (Cut 2 without swaps), and R-11b | O-22 | Wed 2026-12-09 14:00 / Wed 02:00 |
| D-10 (first form), or N-07 and M-05 (second form) | O-06b | Fri 2026-12-11 22:00 / Fri 10:00 |
| D-12 to D-17 (N-08 to N-13, M-06 to M-11) | O-17 | Sun 2026-12-13 10:00 / Sat 22:00 |
| D-18 (N-14, M-12) | O-23, in the O-18 sitting | Mon 2026-12-14 14:00 / Mon 02:00 |

Each of D-05 to D-09 needs the owner's two keys, so O-22 is one sitting with the Seeker and the desktop wallet. If O-22 does not happen by its latest moment, the Cut 2 clips come from the rehearsal squadron (rows R-11 to R-14), and the demo ledger continues as "Demo, no Cut 2 sitting" (rows M-05 to M-12), which the check covers.

### Cut 2 without swaps

Used when Cut 2 swaps are cut (plan section 1.2, "If swaps are cut") but the O-22 sitting still runs. Rows N-05 and N-06 replace D-05 to D-09; the swap never happens, so the vault keeps 1.9976 SOL and 16.344 USDC free:

- The short is trimmed, not resized to a swap target: with SOL at 1.9976 the standing target is already 1.00, so the only hedge proposal Cut 2 can show is a planner trim. N-05 lowers the short from 1.00 to 0.95 SOL (ratio 47.6%, inside the band; size change $6.50, collateral untouched, 2.84x). 0.95 is what the target becomes after the float transfer (N-08: 50% of 1.8976 SOL), so the planner finds no difference at N-09.
- The transfer to a new recipient is 10.00 USDC (N-06), not 40.00: the vault holds 16.344 USDC free, so 40.00 does not fit, and a pending Review proposal for more than the balance would be contradicted by its own simulation. 10.00 is 61% of free USDC and 3.1% of NAV. Whether the Review row reads "large share of treasury" depends on the INT-01 threshold, which the plan does not give; the verdict itself comes from the new recipient.
- No Stop swap exists on the demo squadron in this variant. The Stop swap of Cut 2 comes from the rehearsal squadron (R-11 and R-11b).

### Long-tail buy depends on the Cut 2 swap

D-10 spends 25.00 USDC from the vault and the demo vault holds 16.344 USDC free after D-04, so the first form of O-06b (approve the swap proposal the app drafts) works only after D-06 has added the swap proceeds (81.279 USDC free). Dependency: D-10 needs D-06, and D-06 needs O-22. When the Cut 2 swaps are not run (rows N-05 to N-14, or no O-22 sitting, rows M-05 to M-12) the owner uses the second form: he buys the token on his own account and sends 245.0 LT to the vault (N-07, M-05). The vault pays nothing for it, so the free USDC stays at 16.344 and every later row fits (the 5.00 USDC payment, 19.445 free after it).

### Phone capture of the Stop swap and its rejection

Row R-11b produces it on the rehearsal squadron: proposal #10 (R-11, created with a 2% slippage setting, verdict Stop) is rejected on the phone by the Seeker key. Name of the capture: **C2-STOP-PHONE**, a Seeker screen recording from the lock-screen alert through S10 (Stop chip, the unticked "I read the warning" gate, approve locked, hold-to-reject, the Seed Vault signature) plus stills of S10 and the rejection signature; QA-06b files it under `proof/cut2/swap/` and the Cut 2 script cites it (claims 1 and 6). The Seeker key is the third voter of the rehearsal squadron (F-06c), so Voter 2's rejection in R-11 and the Seeker's rejection in R-11b reach the cutoff for threshold 2 (3 voters minus 2, plus 1) and the proposal becomes Rejected. The capture is taken in the O-22 sitting, with the owner's Seeker and the swap run by WEB-26 already on chain. When the sitting does not happen, the same screens from the Android emulator (A-16 captures) stand in and are labelled as the emulator; the demo row D-05 gives the same capture on the owner's own Seeker.

## Basis

| Item | Value used |
|---|---|
| SOL reference price | 130 USDC, held flat; every amount is in native units, so a price move changes the USD columns only |
| Long-tail token (LT) | Sizing price 0.10 USDC, quoted impact 2.0% on the buy and 0.8% per tranche on the sale; replace with the token G-LT1 chooses and rerun the check |
| Policy values | Hedge band, standing short target, leverage cap and demo collateral are the Working policy values at the top of this file |
| Collateral rule | Collateral at open is notional divided by the leverage cap, rounded up to 0.50 USDC. Collateral stays in the position on a resize, so a decrease lowers leverage; the check also holds leverage at or under the cap after every row, and margin at a 25% price rise (equity at least 5% of notional) |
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

Voters V1 and V2 are the two hot keys; the agent key is Initiate-only. Rows marked "if the venue is live" run only when the venue rule allows (their proposal numbers are #3 to #8); the check passes with and without them (without them the vault holds 0.0100 SOL more and the later resize target is 0.19 SOL instead of 0.18). Signer wallets start at V1 0.0800 and V2 0.0400 SOL.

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
| R-11b | Phone capture C2-STOP-PHONE: the Seeker key rejects the Stop swap of R-11 on the phone [O-22, WEB-26] (proposal #10) | Seeker key signs the rejection in the app with the Seed Vault; with Voter 2's rejection in R-11 it is the second of three voters, so the proposal becomes Rejected. Nothing executes | Swap 0.12 SOL to USDC not executed; verdict Stop, minimum received 15.304 USDC (1.9% under reference); approve locked behind the warning gate; hold-to-reject | Seeker key 0.000055 (the owner's wallet, not in the signer list below) | 0.4876 (no change) | 13.931 (no change) | 0.0 (no change) | 0.25 / 10.98 (no change) | 51.3%, 0.2376 |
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
| R-22 | Pay the contractor 5 USDC (ChatGPT draft card, press-and-hold) [WEB-27] (proposal #17) | The press-and-hold sends the confirm code and the server creates the proposal with the rehearsal agent key (Initiate-only); Voter 1 and Voter 2 approve; Voter 2 executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Agent key 0.003755 (rent and fee, from its float); Voter 1 0.000055; Voter 2 0.000110 | 0.3176 (no change) | 32.756 to 27.756 | 65.3 (no change) | 0.18 / 10.98 (no change) | 56.7%, 0.1376 |

Signer wallets at the end (Rehearsal with venue rows): Voter 1 0.0273 SOL, Voter 2 0.0384 SOL, Agent key 0.0386 SOL.

## Demo squadron

Voters are the Desktop wallet and the Seeker key, 0.0500 SOL each (O-06); the agent key is Initiate-only and a member from creation. The standing short opens at D-04, is resized at D-07 and D-13, and stays open through the judging windows. Two variants follow the full ledger: Cut 2 without swaps (rows N-05 to N-14) and no Cut 2 sitting (rows M-05 to M-12); both start from the end of D-04.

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

#### Cut 2 (Wed 2026-12-09, sitting O-22)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-05 | Swap 0.50 SOL to USDC, first proposal (2% slippage setting) [O-22] (proposal #4) | Desktop wallet creates; Seeker key rejects. Nothing executes | Swap 0.50 SOL to USDC; reference 65.00 USDC; minimum received 63.765 USDC (1.9% under reference); verdict Stop | Desktop wallet 0.003755; Seeker key 0.000055 | 1.9976 (no change) | 16.344 (no change) | 0.0 (no change) | 1.00 / 43.42 (no change) | 50.1%, 0.9976 |
| D-06 | Swap 0.50 SOL to USDC, re-proposed [O-22] (proposal #5) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock | Swap 0.50 SOL to 64.935 USDC (reference 65.00, minimum received 0.1% under); verdict Pass | Desktop wallet 0.003755; Seeker key 0.000110; temporary wrapped-SOL account 0.00204 refunded in the same transaction | 1.9976 to 1.4976 | 16.344 to 81.279 | 0.0 (no change) | 1.00 / 43.42 (no change) | 66.8%, 0.4976 |
| D-07 | After the swap: resize the standing short to 0.75 SOL (50% of holdings) [O-22] (proposal #6) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 1.00 to 0.75 SOL (size change $32.50); collateral change 0; fee 0.0195 USDC from collateral; leverage 2.25x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 1.00 / 43.42 to 0.75 / 43.40 | 50.1%, 0.7476 |
| D-08 | Transfer to a new recipient, shown with verdict Review [O-22] (proposal #7) | Desktop wallet creates; Seeker key rejects. Nothing executes | Send 40.00 USDC to a new address; 12.5% of NAV; verdict Review | Desktop wallet 0.003755; Seeker key 0.000055 | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7476 |
| D-09 | Swap 0.30 SOL to USDC at a 2% slippage setting, left for the judging windows (Stop) [O-22] (proposal #8) | Desktop wallet creates; stays Pending | Swap 0.30 SOL to USDC; minimum received 1.9% under reference; verdict Stop; not executed | Desktop wallet 0.003755 | 1.4976 (no change) | 81.279 (no change) | 0.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7476 |

#### Cut 3 (Fri 2026-12-11 to Tue 2026-12-15)

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| D-10 | Buy the long-tail token with 25 USDC (app drafts the swap; first form, needs the proceeds of D-06) [O-06b] (proposal #9) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Swap 25.00 USDC to 245.0 LT (quoted impact 2.0%) | Seeker key 0.003755; Desktop wallet 0.000110; vault 0.00204 (new token account for LT) | 1.4976 to 1.4956 | 81.279 to 56.279 | 0.0 to 245.0 | 0.75 / 43.40 (no change) | 50.1%, 0.7456 |
| D-11 | After the swap: planner recomputes the standing short [O-06b] | No transaction | Target 0.75 SOL against open 0.75 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.4956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 (no change) | 50.1%, 0.7456 |
| D-12 | Fund the agent's rent float: 0.10 SOL to the agent key [O-17] (proposal #10) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Send 0.10 SOL to the agent key | Seeker key 0.003755; Desktop wallet 0.000110 | 1.4956 to 1.3956 | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 (no change) | 53.7%, 0.6456 |
| D-13 | After the float transfer: resize the standing short to 0.70 SOL (50% of holdings) [O-17] (proposal #11) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 0.75 to 0.70 SOL (size change $6.50); collateral change 0; fee 0.0039 USDC from collateral; leverage 2.10x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.3956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.75 / 43.40 to 0.70 / 43.40 | 50.2%, 0.6956 |
| D-14 | Agent key tries to approve and to execute a pending proposal (proof of the refusals) [O-17] | Agent key signs both, sent with preflight off; both fail with Squads `Unauthorized` | No amount moves | Agent key 0.000110 | 1.3956 (no change) | 56.279 (no change) | 245.0 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-15 | Agent proposal: sell tranche 1 of 3 of the long-tail token [O-17] (proposal #12) | Agent key creates (memo agent:<runId>); Desktop wallet and Seeker key approve; Seeker key executes after the 60 s lock | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; Desktop wallet 0.000055; Seeker key 0.000110; agent pays from its float | 1.3956 (no change) | 56.279 to 64.380 | 245.0 to 163.3 | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-16 | After the swap: planner recomputes the standing short [O-17] | No transaction | Target 0.70 SOL against open 0.70 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.3956 (no change) | 64.380 (no change) | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-17 | Agent proposal: sell tranche 2 of 3, left Pending for the judging windows [O-17] (proposal #13) | Agent key creates (memo agent:<runId>); stays Pending | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; agent pays from its float | 1.3956 (no change) | 64.380 (no change) | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |
| D-18 | Pay the contractor 5 USDC (ChatGPT draft card, press-and-hold) [O-23] (proposal #14) | The press-and-hold sends the confirm code and the server creates the proposal with the demo agent key (Initiate-only); Desktop wallet approves; Seeker key approves, then executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Agent key 0.003755 (rent and fee, from its float); Desktop wallet 0.000055; Seeker key 0.000110 | 1.3956 (no change) | 64.380 to 59.380 | 163.3 (no change) | 0.70 / 43.40 (no change) | 50.2%, 0.6956 |

Signer wallets at the end (Demo): Desktop wallet 0.0159 SOL, Seeker key 0.0415 SOL, Agent key 0.0886 SOL. The Desktop wallet creates most proposals, so it is the one to top up before upkeep (L-07) creates anything more. The agent key creates the contractor payment, so its float (0.10 SOL from D-12) pays that rent.

### Variant: Cut 2 without swaps (O-22 runs, swaps are cut)

Starts from the end of D-04 (1.9976 SOL, 16.344 USDC, short 1.00 SOL on 43.42 USDC). Rows N-05 and N-06 are the Cut 2 rows; N-07 to N-14 are the Cut 3 rows with the second form of O-06b.

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| N-05 | Cut 2 without swaps: trim the standing short to 0.95 SOL [O-22] (proposal #4) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 1.00 to 0.95 SOL (size change $6.50); collateral change 0; fee 0.0039 USDC from collateral; leverage 2.84x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.9976 (no change) | 16.344 (no change) | 0.0 (no change) | 1.00 / 43.42 to 0.95 / 43.42 | 47.6%, 1.0476 |
| N-06 | Cut 2 without swaps: transfer to a new recipient, shown with verdict Review [O-22] (proposal #5) | Desktop wallet creates; Seeker key rejects. Nothing executes | Send 10.00 USDC to a new address; 3.1% of NAV, 61% of free USDC; verdict Review | Desktop wallet 0.003755; Seeker key 0.000055 | 1.9976 (no change) | 16.344 (no change) | 0.0 (no change) | 0.95 / 43.42 (no change) | 47.6%, 1.0476 |
| N-07 | Long-tail position arrives, second form of O-06b: the owner buys the token on his own account and sends it [O-06b] | Owner's wallet swaps, then sends the tokens to the vault; no proposal | Owner spends 25.00 USDC of his own; vault receives 245.0 LT (quoted impact 2.0%) | owner pays the vault token account rent 0.00204; vault none | 1.9976 (no change) | 16.344 (no change) | 0.0 to 245.0 | 0.95 / 43.42 (no change) | 47.6%, 1.0476 |
| N-08 | Fund the agent's rent float: 0.10 SOL to the agent key [O-17] (proposal #6) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Send 0.10 SOL to the agent key | Seeker key 0.003755; Desktop wallet 0.000110 | 1.9976 to 1.8976 | 16.344 (no change) | 245.0 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-09 | After the float transfer: planner recomputes the standing short [O-17] | No transaction | Target 0.95 SOL against open 0.95 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.8976 (no change) | 16.344 (no change) | 245.0 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-10 | Agent key tries to approve and to execute a pending proposal (proof of the refusals) [O-17] | Agent key signs both, sent with preflight off; both fail with Squads `Unauthorized` | No amount moves | Agent key 0.000110 | 1.8976 (no change) | 16.344 (no change) | 245.0 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-11 | Agent proposal: sell tranche 1 of 3 of the long-tail token [O-17] (proposal #7) | Agent key creates (memo agent:<runId>); Desktop wallet and Seeker key approve; Seeker key executes after the 60 s lock | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; Desktop wallet 0.000055; Seeker key 0.000110; agent pays from its float | 1.8976 (no change) | 16.344 to 24.445 | 245.0 to 163.3 | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-12 | After the swap: planner recomputes the standing short [O-17] | No transaction | Target 0.95 SOL against open 0.95 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.8976 (no change) | 24.445 (no change) | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-13 | Agent proposal: sell tranche 2 of 3, left Pending for the judging windows [O-17] (proposal #8) | Agent key creates (memo agent:<runId>); stays Pending | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; agent pays from its float | 1.8976 (no change) | 24.445 (no change) | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| N-14 | Pay the contractor 5 USDC (ChatGPT draft card, press-and-hold) [O-23] (proposal #9) | The press-and-hold sends the confirm code and the server creates the proposal with the agent key (Initiate-only); Desktop wallet approves; Seeker key approves, then executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Agent key 0.003755 (rent and fee, from its float); Desktop wallet 0.000055; Seeker key 0.000110 | 1.8976 (no change) | 24.445 to 19.445 | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |

Signer wallets at the end (Demo, Cut 2 without swaps): Desktop wallet 0.0310 SOL, Seeker key 0.0455 SOL, Agent key 0.0886 SOL.

### Variant: no Cut 2 sitting (O-22 does not happen)

Starts from the end of D-04. The Cut 2 clips come from the rehearsal squadron. The second form of O-06b puts the token in the vault, and the float transfer then moves the standing target to 0.95 SOL, so M-07 resizes the short.

| # | Action | Who signs | Amounts | Fees and rent (SOL) | Vault SOL | Vault USDC | Vault LT | Open short, SOL / collateral USDC | Hedge ratio after, net SOL after |
|---|---|---|---|---|---|---|---|---|---|
| M-05 | Long-tail position arrives, second form of O-06b: the owner buys the token on his own account and sends it [O-06b] | Owner's wallet swaps, then sends the tokens to the vault; no proposal | Owner spends 25.00 USDC of his own; vault receives 245.0 LT (quoted impact 2.0%) | owner pays the vault token account rent 0.00204; vault none | 1.9976 (no change) | 16.344 (no change) | 0.0 to 245.0 | 1.00 / 43.42 (no change) | 50.1%, 0.9976 |
| M-06 | Fund the agent's rent float: 0.10 SOL to the agent key [O-17] (proposal #4) | Seeker key creates and approves; Desktop wallet approves, then executes after the 60 s lock | Send 0.10 SOL to the agent key | Seeker key 0.003755; Desktop wallet 0.000110 | 1.9976 to 1.8976 | 16.344 (no change) | 245.0 (no change) | 1.00 / 43.42 (no change) | 52.7%, 0.8976 |
| M-07 | After the float transfer: resize the standing short to 0.95 SOL (50% of holdings) [O-17] (proposal #5) | Desktop wallet creates and approves; Seeker key approves, then executes after the 60 s lock; Jupiter keeper fills | Decrease the short from 1.00 to 0.95 SOL (size change $6.50); collateral change 0; fee 0.0039 USDC from collateral; leverage 2.84x | Desktop wallet 0.003755; Seeker key 0.000110; request rent 0.005 held and refunded at fill | 1.8976 (no change) | 16.344 (no change) | 245.0 (no change) | 1.00 / 43.42 to 0.95 / 43.42 | 50.1%, 0.9476 |
| M-08 | Agent key tries to approve and to execute a pending proposal (proof of the refusals) [O-17] | Agent key signs both, sent with preflight off; both fail with Squads `Unauthorized` | No amount moves | Agent key 0.000110 | 1.8976 (no change) | 16.344 (no change) | 245.0 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| M-09 | Agent proposal: sell tranche 1 of 3 of the long-tail token [O-17] (proposal #6) | Agent key creates (memo agent:<runId>); Desktop wallet and Seeker key approve; Seeker key executes after the 60 s lock | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; Desktop wallet 0.000055; Seeker key 0.000110; agent pays from its float | 1.8976 (no change) | 16.344 to 24.445 | 245.0 to 163.3 | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| M-10 | After the swap: planner recomputes the standing short [O-17] | No transaction | Target 0.95 SOL against open 0.95 SOL; difference 0.0000 SOL is under the 0.05 SOL resize step, so no proposal | none | 1.8976 (no change) | 24.445 (no change) | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| M-11 | Agent proposal: sell tranche 2 of 3, left Pending for the judging windows [O-17] (proposal #7) | Agent key creates (memo agent:<runId>); stays Pending | Sell 81.7 LT for 8.101 USDC (impact 0.8%, under the 1.0% pool-impact cap) | Agent key 0.003755; agent pays from its float | 1.8976 (no change) | 24.445 (no change) | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |
| M-12 | Pay the contractor 5 USDC (ChatGPT draft card, press-and-hold) [O-23] (proposal #8) | The press-and-hold sends the confirm code and the server creates the proposal with the agent key (Initiate-only); Desktop wallet approves; Seeker key approves, then executes after the 60 s lock | Send 5.00 USDC to the contractor address (a rig-held key with a USDC account) | Agent key 0.003755 (rent and fee, from its float); Desktop wallet 0.000055; Seeker key 0.000110 | 1.8976 (no change) | 24.445 to 19.445 | 163.3 (no change) | 0.95 / 43.42 (no change) | 50.1%, 0.9476 |

Signer wallets at the end (Demo, no Cut 2 sitting): Desktop wallet 0.0348 SOL, Seeker key 0.0456 SOL, Agent key 0.0886 SOL.


## End state

| Squadron | SOL | USDC free | LT | Open short | Position collateral | Hedge ratio | Net SOL exposure | NAV at reference |
|---|---|---|---|---|---|---|---|---|
| Rehearsal | 0.3176 | 27.756 | 65.3 | 0.18 SOL | 10.975 USDC | 56.7% | 0.1376 SOL | 86.55 USDC |
| Demo | 1.3956 | 59.380 | 163.3 | 0.70 SOL | 43.399 USDC | 50.2% | 0.6956 SOL | 300.54 USDC |

Demo standing short during the judging windows: 0.70 SOL ($91.00) on 43.40 USDC of collateral, 2.10x at the start. In both demo variants the standing short is 0.95 SOL ($123.50) on 43.42 USDC of collateral, 2.84x at the start, under the 3.0x cap; the reserve and liquidation figures below are for the full ledger and are recomputed by the app for the variants. A reserve of 4.00 USDC covers borrow fees at the rate ceiling to 25 Dec, which gives 2.31x and a liquidation about 42% above the entry price (the app computes the exact figure). The pending Stop swap of 0.30 SOL, if it were ever executed, would leave a hedge ratio of 63.9%, inside the band.

Long-tail position on the demo vault: 8.0% of NAV before tranche 1 and 5.3% after (NAV 305.60 and 305.54 USDC at mark). A single-asset cap set between those two figures shows a breach before the agent proposal and a pass after tranche 1. In the two demo variants (rows N-07 to N-14, M-05 to M-12) the figures are 7.4% and 4.9% (NAV 330.95 and 330.88 USDC), so the cap sits between 4.9% and 7.4%. On the rehearsal vault the figures are 10.7% and 7.1%. The second breach on the Cut 3 policy screen is not a hedge-band breach, because the band holds at every row; the policy fixture chooses it (for example the runway floor).

Proposal rent held in proposal accounts at the end: 14 proposals x 0.0037 SOL on the demo squadron, 17 on the rehearsal squadron; it returns to vault 0 when they are closed, and nothing in this ledger depends on it.

## Check

`docs/video/check_ledger.py` reads the tables of this file, rebuilds every ledger from the actions and checks every row; run it with `python3 docs/video/check_ledger.py` (add `--scripts` to compare the proposal numbers in the three video scripts with the rows they cite). The policy values come from the Working policy values table. Rules: (1) the vault balance before each row covers its outflow, including the temporary rent, the request rent and the token account; (2) each row starts where the previous row ended; (3) hedge ratio stays between 0% and 75% and the short never exceeds SOL held, after every row; (4) leverage stays at or under 3.0x, and the opening collateral is notional divided by 3.0 rounded up to 0.50 USDC (43.50 USDC for the demo short); (5) after every executed swap of SOL the standing short is within 0.05 SOL of 50% of SOL held; (6) at every row the band also holds with the SOL price 20% lower and 25% higher, and the position keeps margin (equity at least 5% of notional at +25%); (7) each signer wallet stays above 0.005 SOL and the end balances printed above equal the replay; (8) a pending proposal, if executed, fits the balance and the band, at its row and at the end of the ledger.

| Ledger | Rows | Swaps | Resized after swap | Result |
|---|---|---|---|---|
| Rehearsal with venue rows | 23 | 2 | 1 | pass |
| Rehearsal without venue rows | 17 | 2 | 1 | pass |
| Demo | 18 | 3 | 1 | pass |
| Demo, Cut 2 without swaps (N-05 to N-14) | 14 | 1 | 0 | pass |
| Demo, no Cut 2 sitting (M-05 to M-12) | 12 | 1 | 0 | pass |

The two demo variants start from the end of D-04 and have no SOL swap, so rule 5 does not apply to them; their long-tail buy is the second form of O-06b. Between a swap and its resize the hedge ratio reaches 66.8% on the demo vault and 68.0% on the rehearsal vault at the reference price, under the 75% ceiling; the resize row follows at once. Variant end states: Cut 2 without swaps and no Cut 2 sitting both end at 1.8976 SOL, 19.445 USDC free, 163.3 LT and a short of 0.95 SOL on 43.42 USDC (50.1%, net 0.9476 SOL).
