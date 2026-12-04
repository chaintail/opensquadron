# Cut 2 video: script and shot list

Video for the CoinMarketCap API hackathon submission, track "Markets and Trading Tools" (tag `v0.2.0-cmc`). The first 60 seconds follow the table of plan section 1.2 beat for beat: a swap stopped by two price sources and rejected, the same swap re-proposed and executed, the hedge and transfer checks, and the CoinMarketCap evidence.

The four beats keep the timings of section 1.2. What can change between takes is the squadron the footage comes from, the phone app that shows the panel, and one voice line (see "Takes").

## Sources

- **Amounts.** Every amount comes from `docs/video/demo-ledger.md` (the ledger), cited by row id. The video shows the Cut 2 rows: D-05 to D-08 on the demo squadron (N-05 and N-06 when swaps are cut), or R-11 to R-14 on the rehearsal squadron.
- **Claims.** Every spoken or on-screen claim cites a proof file in `proof/`, the signing check in `packages/txcheck/README.md`, or a line of the fact check of 2026-12-04 (`research/facts.md` in the plan folder, cited as "facts, line N"). The claim table at the end lists each one with the task that writes its proof file.
- **Words on screen.** The panel, drawer and swap screen render their words from the screen specs `docs/design/screens/cut23/S18-intelligence.md`, `S17-data-sources.md` and `S08-swap.md`, and decoded actions from `packages/decode/src/words/wording.json`. The script fixes the values shown, not those words.

## Which squadron

The ledger section "Owner steps the demo rows need" gives rows D-05 to D-09 the owner step O-22 (a sitting with the Seeker and the desktop wallet, latest Wed 2026-12-09 14:00 ICT / Wed 02:00 ET). If O-22 does not happen, the Cut 2 clips come from the rehearsal squadron. WEB-26 and QA-06a also run on the rehearsal squadron.

- **Rehearsal squadron (the take when O-22 is missed).** Amounts from rows R-11 to R-14. Every beat carries a caption with the rehearsal squadron's name.
- **Demo squadron.** Used when O-22 is run before CP8 (Wed 2026-12-09 14:00 ICT / Wed 02:00 ET). Amounts from rows D-05 to D-08, or N-05 and N-06 when swaps are cut (see "Takes").

On both squadrons the phone signer is the Seeker key: the second voter of the demo squadron, and a voter of the rehearsal squadron through F-06c (`proof/rig-members.json`). In rows R-11 to R-14 Voter 2 votes and executes; when the Seeker key signs in its place, only the signer-fee column moves and the vault columns stay as the ledger shows.

## Amounts on screen

| What the screen shows | Demo squadron | Rehearsal squadron | Ledger |
|---|---|---|---|
| Swap with the Stop verdict: proposal index | #4 | #10 | D-05, R-11 |
| Swap amount | 0.50 SOL to USDC | 0.12 SOL to USDC | D-05, R-11 |
| Reference value of the SOL sold | 65.00 USDC | 15.60 USDC | D-05, R-11; Basis, SOL reference price 130 USDC |
| Minimum received | 63.765 USDC, 1.9% under the reference | 15.304 USDC, 1.9% under the reference | D-05, R-11 |
| Slippage setting that produced it | 2% | 2% | D-05, R-11 |
| Price tolerance of the squadron | 0.50% | 0.50% | plan section 1.2 (default of the one policy field) |
| Verdict; what happens | Stop; the phone signer rejects; nothing executes | Stop; the phone signer rejects; nothing executes | D-05, R-11, R-11b |
| Re-proposed swap: proposal index | #5 | #11 | D-06, R-12 |
| Received | 64.935 USDC for 0.50 SOL, minimum received 0.1% under the reference | 15.584 USDC for 0.12 SOL, minimum received 0.1% under the reference | D-06, R-12 |
| Verdict; what happens | Pass; approved, executed after the 60 s lock | Pass; approved, executed after the 60 s lock | D-06, R-12; Basis, Time lock |
| Vault 0 before and after the swap | 1.9976 to 1.4976 SOL; 16.344 to 81.279 USDC | 0.4876 to 0.3676 SOL; 13.931 to 29.515 USDC | D-06, R-12 |
| Hedge resize: proposal index | #6 | #12 | D-07, R-13 |
| Short before and after | 1.00 to 0.75 SOL | 0.25 to 0.18 SOL | D-07, R-13 |
| Size change | 0.25 SOL, $32.50 | $9.10 | D-07 (Script amounts to change, row 4), R-13 |
| Collateral change, fee, leverage after | 0; 0.0195 USDC; 2.25x | 0; 0.0055 USDC; 2.13x | D-07, R-13 |
| Hedge ratio after | 50.1% | 49.0% | D-07, R-13 |
| Transfer: proposal index | #7 | #13 | D-08, R-14 |
| Transfer amount | 40.00 USDC to a new address | 10.00 USDC to a new address | D-08, R-14 (Script amounts to change, row 5) |
| Share of NAV | 12.5% | 11.3% | D-08, R-14 |
| Verdict; what happens | Review; the phone signer rejects; nothing executes | Review; the phone signer rejects; nothing executes | D-08, R-14 |

- USD figures move with the SOL price at recording. The native amounts (SOL sold, SOL short, USDC sent) and the percentages are what the ledger fixes. The take uses the figures `proof/cut2/core/` and `proof/cut2/swap/` record, and QA-11b checks them against this table.
- The ledger gives one reference value per swap. Each provider's own price (the "CMC price" and "Coingecko price" rows of the panel) is read on screen, and neither the voice nor a caption names it.
- The limit price of the hedge resize and its gap to the market are computed by the app; the ledger gives no figure, so neither the voice nor a caption names one.
- Rehearsal indexes #10 to #13 and the 0.18 SOL target assume the venue rows R-04 to R-09 ran. Without them the index is read from the proposal on screen and the resize target is 0.19 SOL (ledger, Rehearsal squadron, opening note).

## Shot list

Footage: desktop and phone captures of the Cut 2 rows from WEB-26 (`apps/web/integration/cut2/`) and QA-06a (`proof/cut2/core/`), the swap run of QA-06b (`proof/cut2/swap/`), Android captures from A-24 when the Android panel ships, and the `cmc-proof` run of L-08 (`proof/cut2/cmc-proof.txt`).

Voice lines are written for a plain read: short sentences, numerals, one idea each. "The limit" in the third beat is the 0.5% named in the first.

| Video time | On screen | Voice | Words (limit) |
|---|---|---|---|
| 0:00 to 0:20 | Phone lock screen with the alert for the swap proposal (#4; rehearsal #10): "Swap SOL to USDC needs approval", as the alert renders it. Tap: S10 proposal detail on the phone. The decoded swap sentence (0.50 SOL to USDC; rehearsal 0.12 SOL), the "Simulated as vault" tag. Intelligence panel: verdict chip "Stop", "1.9% under market", "Tolerance 0.50%"; input rows CMC price and Coingecko price with their ages, "Minimum received" 63.765 USDC (rehearsal 15.304 USDC); the CoinGecko attribution line. The dock: the gate "I read the warning above" unticked, approve locked. The signer taps Reject, holds to confirm, the Seed Vault signs; the reject signature. | "A swap needs his approval. This proposal lets the swap lose almost 2%. The limit is 0.5%. Two price sources, CoinMarketCap and CoinGecko, show it before anyone approves. Approve stays locked until he confirms the warning. He rejects it." | 39 (52) |
| 0:20 to 0:38 | Desktop, S08 Swap: the same swap re-entered, check card "Pass", "0.1% under market", pool depth; "Create proposal"; the Desktop wallet signs the create and its approval (#5; rehearsal #11). Phone, S10: panel "Pass", the "Minimum received" and "Pool depth" rows. Hold to approve, Seed Vault, signature. Jump cut to the time-lock chip near 0:00, hold to execute, signature. Overview: vault 0 goes from 1.9976 SOL and 16.344 USDC to 1.4976 SOL and 81.279 USDC (rehearsal 0.4876 SOL and 13.931 USDC to 0.3676 SOL and 29.515 USDC). | "Proposed again, the swap can lose only 0.1%. The market pool is far bigger than the trade. The check says Pass. Before his key signs, the app checks the transaction is exactly what it showed him. After the time lock, he executes." | 42 (46) |
| 0:38 to 0:50 | Phone or desktop, S10 of the hedge resize (#6; rehearsal #12): the decoded decrease of the SOL-PERP short from 1.00 to 0.75 SOL (rehearsal 0.25 to 0.18 SOL), caption "0.25 SOL · $32.50" (rehearsal "$9.10"); panel row "Limit price" with its gap "from market", inside "Tolerance 0.50%". Then S10 of the transfer (#7; rehearsal #13): 40.00 USDC (rehearsal 10.00 USDC) to a new address; panel rows new recipient and share of treasury 12.5% (rehearsal 11.3%); verdict chip "Review". | "The hedge change, 0.25 SOL, is inside the limit. Paying 40 USDC to a new address gets Review: look twice." | 20 (31) |
| 0:50 to 0:60 | S17 Data sources drawer: the CoinMarketCap group, one row per endpoint with "Last live call" time, status "OK 200" and latency; the call log expanded. Terminal: `node scripts/cmc-proof.mjs` printing each live call with the key redacted and a 200 per endpoint. README section "CoinMarketCap integration" with the endpoint list. Repo link and the Cut 2 URL. | "Each CoinMarketCap feed shows its last live call, time and status. The proof script prints each call, with our key hidden. All open source." | 24 (26) |

Word limits are the beat length times 2.6 words per second, rounded down, as in the Cut 1 script. Each line is counted as written, a numeral as one word.

### Takes

| Situation (plan reference) | Change to the footage | Change to the voice |
|---|---|---|
| Rehearsal squadron (the take when O-22 is missed; ledger, Owner steps the demo rows need) | Rehearsal amounts of the table above; every beat captioned with the rehearsal squadron's name | 0:38: "The hedge change is inside the limit. Paying 10 USDC to a new address gets Review: look twice." (18 words) |
| Android intelligence panel ships (A-16, captures from A-24) | Phone beats show the OpenSquadron Android app | none |
| Android intelligence panel left Cut 2 (Cut 2 cut line 2) | Phone beats show the web app at 390 px in Chrome on the Seeker; the Seed Vault signs through Mobile Wallet Adapter (the path WEB-24 tests) | none |
| No Telegram alert (O-03e fallback) | 0:00 opens on S09 Proposals with the swap at the top of "Needs you" | none |
| CoinMarketCap DEX liquidity left Cut 2 (Cut 2 cut line 4) | The "Pool depth" row shows CoinGecko as its source | none: the voice names no source for the pool |
| Swaps left Cut 2 (Cut 2 cut line 3) | The video opens on the hedge and transfer checks of the 0:38 beat. The demo squadron uses ledger rows N-05 and N-06 (Cut 2 without swaps): the hedge proposal is the trim of the short from 1.00 to 0.95 SOL, "0.05 SOL · $6.50", ratio 47.6% (proposal #4), and the transfer is 10.00 USDC to a new address, 3.1% of NAV (proposal #5), because 40.00 USDC does not fit the 16.344 USDC free without D-06's proceeds. The Stop swap of the first beat comes from the rehearsal squadron (R-11, R-11b, #10) and is captioned with its name | 0:38: "The hedge change, 0.05 SOL, is inside the limit. Paying 10 USDC to a new address gets Review: look twice." (20 words) |

## Recording notes

- The Stop swap is a real proposal whose frozen minimum sits 1.9% under the reference because of a 2% slippage setting (plan section 1.2). Nothing in it is staged. On S08 such a swap needs "Create proposal anyway" under the gate "I read the warning above"; that create happens before the video and is not shown.
- The 60 s time lock does not fit the 0:20 beat. The jump cut keeps the countdown chip in frame on both sides, so the elapsed time stays readable; no frame shows a state the chain has not reached.
- The hedge resize is shown before its approvals. Its approvals, execute and keeper fill happen off camera in the same run (ledger D-07 or R-13), so the 0:38 beat never shows a stale panel on an executed proposal.
- The transfer is rejected after its shot (ledger D-08 or R-14). Nothing executes.
- The drawer and the README list only endpoints that answered (plan section 9, risk 9; G-M1 in `proof/gates/m1.json`). The script names no endpoint path; the shot shows the list QA-06a recorded, and L-01b's README section equals it.
- The terminal shot runs `scripts/cmc-proof.mjs` with the key in the environment of the recording host. The frame shows the redacted key only; no shell history, environment listing or `.env` file is in frame.
- On the demo squadron, row D-09 leaves a 0.30 SOL swap with a Stop verdict pending for the judging windows (L-07 keeps it). It is not in the first 60 seconds. A judge who opens the live link sees it under "Needs you".
- After 0:60 the video may run on: the listing asks for a demo video and sets no length (facts, line 33). A later beat, such as the S16 market strip, takes its amounts from the ledger and adds its claims to the table below.

## Differences from the section 1.2 table

| Section 1.2 says | This script | Why |
|---|---|---|
| Closing note: if the long-tail token is in the vault, the 0:00 beat uses a real thin-pool sale | The SOL to USDC swap only: 0.50 SOL on the demo squadron, 0.12 SOL on the rehearsal squadron | Ledger, Script amounts to change, row 3 (the demo vault buys its long-tail token at D-10, after the Cut 2 submission) |
| 0:38 "Hedge proposal: frozen limit price against the CMC reference" | The resize after the swap, quoted as 0.25 SOL and $32.50 | Ledger, Script amounts to change, row 4 (D-07) |
| 0:38 "Transfer proposal: new recipient · large share of treasury · Review" | 40.00 USDC on the demo squadron, 10.00 USDC on the rehearsal squadron | Ledger, Script amounts to change, row 5 |
| Caption values X, X' and Y | Reference value 65.00 USDC (rehearsal 15.60) and minimum received 63.765 USDC (rehearsal 15.304) from the ledger; each provider's price read on screen | The ledger fixes one reference value per swap, not each provider's figure |
| "1.9% under reference" | The panel's own words, "1.9% under market" | S18 spec, words list; the value is the ledger's |
| 0:00 voice: "...lose almost two percent. Two independent price sources say so before anyone signs." | Keeps "almost 2%", names the two sources and the 0.5% limit, says "approves" | The swap's creator signs the create, so "before anyone signs" would be false; "approves" is what the panel precedes |
| Voice only for the 0:00 beat | Voice for all four beats, each inside its word limit | The narration (O-12a) needs a line per beat |
| Every proposal on the demo squadron | Footage from the demo squadron when O-22 runs, otherwise from the rehearsal squadron, named as such | Ledger, Owner steps the demo rows need |

## Claims and their sources

| # | Claim (beat) | Source | Written by |
|---|---|---|---|
| 1 | The alert is real and names a swap proposal that needs approval (0:00) | `proof/cut2/swap/`: create signature of the Stop swap; phone capture of the alert (capture C2-STOP-PHONE, ledger R-11b, or D-05 on the demo squadron) | QA-06b, O-22 |
| 2 | The proposal lets the swap lose almost 2%: minimum received 1.9% under the reference (0:00) | ledger D-05 or R-11; `proof/cut2/swap/` (the Stop verdict's inputs); INT-02 test: 1.9% at tolerance 0.5% gives `stop` | QA-06b, L-11, INT-02 |
| 3 | The limit is 0.5% (0:00) | plan section 1.2: price tolerance, default 0.50%; the verdict inputs in `proof/cut2/swap/` carry the tolerance applied | QA-06b |
| 4 | Two price sources, CoinMarketCap and CoinGecko, show it (0:00) | `proof/cut2/core/`: intelligence panel with live CoinMarketCap and CoinGecko references; `proof/gates/m1.json` and `proof/gates/m2.json` (the endpoints each key serves) | QA-06a, G-M1, G-M2 |
| 5 | Approve stays locked until he confirms the warning (0:00) | WEB-16 Playwright test (the 1.9% case keeps hold-to-confirm locked until acknowledged); A-16 Roborazzi test for the Android take; QA-09b mutations | WEB-16, A-16, QA-09b |
| 6 | He rejects it (0:00) | `proof/cut2/swap/`: reject signature; the phone rejection C2-STOP-PHONE; ledger D-05 or R-11 and R-11b | QA-06b, O-22 |
| 7 | Proposed again, the swap can lose only 0.1%; the check says Pass (0:20) | ledger D-06 or R-12; `proof/cut2/swap/`: the Pass verdict and its inputs; INT-02 test: 0.1% gives `pass` | QA-06b, INT-02 |
| 8 | The market pool is far bigger than the trade (0:20) | `proof/cut2/swap/`: the pool depth input of the Pass verdict | QA-06b |
| 9 | Before his key signs, the app checks the transaction is exactly what it showed him (0:20) | `packages/txcheck/README.md`: `verifyPrepared` compares the SHA-256 of the payload shown with the transaction and re-derives every Squads account before a key signs; web: `docs/security-review/core.md`; Android take: `docs/security-review/android.md` | SQ-08, QA-03a, QA-03b |
| 10 | After the time lock, he executes (0:20) | `proof/cut2/swap/`: approve and execute signatures after the 60 s lock; ledger Basis, Time lock | QA-06b |
| 11 | The hedge change, 0.25 SOL, is inside the limit (0:38) | ledger D-07 (R-13 on the rehearsal squadron); `proof/cut2/core/`: the hedge proposal's verdict with the limit price against the reference | QA-06a |
| 12 | Paying 40 USDC to a new address gets Review (0:38) | ledger D-08 (10 USDC, R-14); `proof/cut2/core/`: the transfer proposal's verdict | QA-06a |
| 13 | Each CoinMarketCap feed shows its last live call, time and status (0:50) | `proof/cut2/core/`: S17 drawer capture and call-log extract; SRV-08 route `/v1/market/calls`. The listing asks for the endpoints used and visible evidence of a real API call (facts, line 32) | QA-06a, SRV-08 |
| 14 | The proof script prints each call, with our key hidden (0:50) | `scripts/cmc-proof.mjs` and its committed output `proof/cut2/cmc-proof.txt` (a 200 for every endpoint the README names) | L-08 |
| 15 | All open source (0:50) | `LICENSE` (Apache-2.0) at the repository root; the public repository from O-01a | F-01 |

QA-11b checks each row before submission. A row whose proof file lacks the signature or result named here takes its beat out of the cut rather than shipping without a source.
