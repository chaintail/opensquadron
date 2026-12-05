# Cut 1 video: script and shot list

Video for the Solana Perps and Prediction Markets submission (tag `v0.1.0-solana-perps`). The first 60 seconds follow the table of plan section 1.1 beat for beat, in two variants:

- **Variant A.** The second signer approves and executes on the Seeker, in the OpenSquadron Android app, with the key held in the Seed Vault.
- **Variant B.** The second approval and the execute come from the OpenSquadron web app at 390 px in a wallet browser on the phone. Used when cut line A applies at CP3 (plan section 9, cut line 7).

Both variants show the same proposal, the same amounts and the same five beats with the same timings. Only the phone footage of 0:00 to 0:07 and 0:22 to 0:42 and two voice lines change.

## Sources

- **Amounts.** Every amount comes from `docs/video/demo-ledger.md` (the ledger), cited by row id. The video shows row D-02 of the demo squadron: the first proposal of that squadron, "Hedge #1".
- **Claims.** Every spoken or on-screen claim cites a proof file in `proof/` or a line of the fact check of 2026-12-04 (`research/facts.md` in the plan folder, cited as "facts, line N"). The claim table at the end lists each one with the task that writes its proof file.
- **Simulation results.** The mainnet-fork simulations of 2026-12-04 (`plan/tests/p0-simulation.md`, committed by G-00 as `proof/gates/j0.json` and `proof/gates/p0.json`) are cited as simulation results, never as mainnet results.

## Amounts on screen (ledger rows D-01 and D-02)

| What the screen shows | Value | Ledger |
|---|---|---|
| Proposal index in the alert, list and detail | #1 | D-02; Script amounts to change, row 1 |
| Vault 0 before the hedge | 2.0000 SOL, 60.000 USDC | D-01 (after) |
| Hedge ratio picked on the slider | 50% | D-02 |
| Short | 1.00 SOL, $130.00 at the 130 USDC reference | D-02; Basis, SOL reference price |
| Collateral | 43.50 USDC from vault 0 | D-02 |
| Leverage | 2.99x | D-02 |
| Open fee | 0.0780 USDC, taken from collateral | D-02 |
| Collateral in the position after the fill | 43.42 USDC | D-02 |
| Vault 0 after the fill | 1.9976 SOL, 16.500 USDC | D-02 |
| Net SOL exposure before and after | 2.0000 SOL to 0.9976 SOL | D-01, D-02 |
| Hedge ratio after | 50.1% | D-02 |
| Time lock | 60 s, threshold 2 | Basis, Time lock |
| Keeper fill | inside 45 s of the execute | Basis, Prices at fill |
| Entry price and PnL | entry equals the reference price; PnL 0 | Basis, Prices at fill |

- USD figures move with the SOL price at recording; native amounts (SOL, USDC collateral, ratio) are what the ledger fixes. Collateral is notional divided by 3.0, rounded up to 0.50 USDC (ledger Working policy values, Leverage cap and Demo collateral; Basis, Collateral rule), so a different SOL price at recording gives a different collateral. The take then uses the figures `proof/cut1/demo.json` records, and QA-11a checks them against that rule.
- The liquidation price, carry and runway are computed by the app on screen. The ledger gives no figure for them, so neither the voice nor any caption names one.
- Who signs (ledger D-02): the Desktop wallet creates and approves; the Seeker key approves, then executes after the 60 s lock; a Jupiter keeper fills.

## Variant A: the Seeker approves

Footage: desktop capture from QA-05w (`proof/cut1/captures/web/`), Seeker clips from QA-05s (`proof/cut1/captures/seeker/`: notification, S05, S10, approve, countdown, execute), both from the owner's sitting O-09b on the demo squadron.

| Video time | On screen | Voice | Words (limit) |
|---|---|---|---|
| 0:00 to 0:07 | Seeker lock screen with the real alert for proposal #1: "Hedge #1 · Short SOL-PERP · needs your approval" (the index as the alert renders it from the proposal). | "Squads treasuries sign in browser wallets. Here the second signer reads the exact short on his phone first." | 18 (18) |
| 0:07 to 0:22 | Desktop, S05 Overview of the demo squadron: NAV, SOL share, runway, 2.0000 SOL and 60.000 USDC in vault 0. Hedge planner: slider to 50%, venue table, short 1.00 SOL, collateral 43.50 USDC, 2.99x, liquidation price, carry, exposure before and after. Click "Create proposal"; the Desktop wallet signs the create and its approval. | "Pick how much SOL exposure to remove. OpenSquadron sizes the short and writes one on-chain proposal." | 16 (39) |
| 0:22 to 0:42 | Seeker, S10 proposal detail decoded on the phone: the open-short sentence from the wording table (Jupiter, SOL-PERP, short 1.00 SOL, collateral 43.50 USDC from vault 0, limit price), the "Simulated as vault" tag, the venue panel. S11: hold to approve, fingerprint, Seed Vault. Jump cut to the time-lock chip near 0:00, hold to execute. Settlement chip from "Waiting for keeper" to "Filled" with the fill signature. | "The phone decodes the proposal itself, from two RPC sources, and signs with a key held in the Seed Vault. After the time lock he executes, and a Jupiter keeper fills the order." | 33 (52) |
| 0:42 to 0:52 | Desktop Risk: the net SOL exposure bar drops from 2.0000 to 0.9976 SOL, hedge ratio 50.1%. Position card: 1.00 SOL short, entry, mark, PnL 0, collateral 43.42 USDC, liquidation price. Explorer tab on the Jupiter Position account: owner equals the vault PDA of vault 0. | "The position belongs to the multisig, not to a trader's wallet." | 11 (26) |
| 0:52 to 0:60 | Venue table with Jupiter, Phoenix and Percolator rows. Proof page with the D-02 signatures (create, two approvals, execute, keeper fill), each linked to the explorer. Repo link and APK link. | "Open source. Every signature in this video is on the Proof page. Member keys stay on devices; agents only propose." | 20 (20) |

### Takes inside variant A

| Situation (plan reference) | Change to the footage | Change to the voice |
|---|---|---|
| FCM push passed (G-A1 (e)) | 0:00 shows the push on the lock screen | none |
| FCM push left Cut 1 (cut line 5) | 0:00 shows the Telegram alert on the lock screen; its link opens S10 in the app | none |
| No Telegram bot either (O-03e fallback) | 0:00 opens on S05 Home with proposal #1 at the top of "Needs you" | none |
| Seeker execute left Cut 1 (cut line 6) | 0:22 to 0:42: the Seeker approves; after the jump cut the desktop shows the countdown and executes. The Desktop wallet pays the execute fee instead of the Seeker key; vault columns of D-02 are unchanged | "...signs with a key held in the Seed Vault. After the time lock the desktop executes, and a Jupiter keeper fills the order." (34 words) |
| Percolator rows R-04 to R-06 ran on the rehearsal squadron (G-P1 passed) | 0:52 adds the Percolator portfolio card from the rehearsal squadron, captioned with the rehearsal squadron's name, with "owner: vault PDA" and its signatures. No Percolator card on the demo squadron | none; see the Percolator line below |
| APK not released (A-13 has no tag) | 0:52 shows the repo link only | none |

## Variant B: the web app in a wallet browser approves

Footage: the same desktop capture as variant A. Phone clips: the web app at 390 px from O-07b (`proof/mobile-web.json` holds its approve signatures) and from O-09b when the owner runs the sitting from the web app.

The second voter of the demo squadron is the Seeker key (ledger, Demo squadron). So on the demo squadron the wallet browser is Chrome on the Seeker, and the Seed Vault signs through Mobile Wallet Adapter (WEB-24 tests this path). The signer column of D-02 is unchanged. A wallet's in-app browser on the iPhone signs only on the rehearsal squadron, where F-06c adds the iPhone wallet key as a voter (`proof/rig-members.json`).

| Video time | On screen | Voice | Words (limit) |
|---|---|---|---|
| 0:00 to 0:07 | Phone lock screen with the Telegram alert for proposal #1: "Hedge #1 · Short SOL-PERP · needs your approval". Tap: the link opens the proposal in the web app on the phone. | "Squads treasuries sign in browser wallets. Here the second signer reads the exact short on his phone first." | 18 (18) |
| 0:07 to 0:22 | Same as variant A. | Same as variant A. | 16 (39) |
| 0:22 to 0:42 | Phone, web app at 390 px in the wallet browser: S10 proposal detail with the same decoded sentence, "Simulated as vault" tag and venue panel. S11: hold to approve, the wallet's own sign sheet, signature. Jump cut to the time-lock chip near 0:00, hold to execute. Settlement chip from "Waiting for keeper" to "Filled" with the fill signature. | "The web app decodes the proposal on his phone, from two RPC sources, and his wallet signs the approval. After the time lock he executes, and a Jupiter keeper fills the order." | 32 (52) |
| 0:42 to 0:52 | Same as variant A. | Same as variant A. | 11 (26) |
| 0:52 to 0:60 | Same as variant A; the APK link appears only if the APK ships as a read and notify client (cut line 7). | Same as variant A. | 18 (20) |

### Takes inside variant B

| Situation (plan reference) | Change to the footage | Change to the voice |
|---|---|---|
| Telegram left Cut 1 (cut line 8) | 0:00 opens on the web app's S09 Proposals at 390 px with proposal #1 under "Needs you" | none |
| No phone take exists (O-07b fallback) | 0:22 to 0:42: the second approval and the execute from a desktop wallet in a second browser window at 390 px. The Seeker key cannot sign there, so this take runs on the rehearsal squadron with rehearsal amounts (table below), captioned with the rehearsal squadron's name | "The web app decodes the proposal itself, from two RPC sources, and the second wallet signs the approval. After the time lock he executes, and a Jupiter keeper fills the order." (31 words) |

## Rehearsal squadron amounts (when O-09b misses its latest moment)

O-09b's fallback puts proof, video and live link on the rehearsal squadron. Every beat keeps its footage and voice; the amounts become row R-02 and the caption names the rehearsal squadron.

| What the screen shows | Value | Ledger |
|---|---|---|
| Proposal index | #1 | R-02 |
| Vault 0 before the hedge | 0.5000 SOL, 25.000 USDC | R-01 (after) |
| Short | 0.25 SOL, $32.50 at the 130 USDC reference | R-02 |
| Collateral, leverage, open fee | 11.00 USDC, 2.95x, 0.0195 USDC | R-02 |
| Collateral in the position after the fill | 10.98 USDC | R-02 |
| Vault 0 after the fill | 0.4976 SOL, 14.000 USDC | R-02 |
| Net SOL exposure before and after; hedge ratio after | 0.5000 to 0.2476 SOL; 50.2% | R-01, R-02 |

In ledger R-02, Voter 2 gives the second approval and executes. When the Seeker key or the iPhone wallet key signs in its place, only the signer-fee column moves; the vault columns stay as above.

## Recording notes

- The 60 s time lock and the keeper fill do not fit the 20 s beat. Each jump cut keeps the countdown chip in frame on both sides, so the elapsed time stays readable; no frame shows a state the chain has not reached.
- The Explorer shot of the Position account is taken after the D-02 fill and before the D-03 close. D-04 reuses the same Position account (ledger Basis, Rent), so a shot after the D-04 fill shows the same owner.
- The decoded sentence on S10 is rendered from `packages/decode/src/words/wording.json`; the script does not fix its words.
- After 0:60 the video may run on (the listing sets no length, facts line 23); any later beat takes its amounts from the ledger rows D-03 and D-04 and adds its claims to the table below.

## Percolator line

Plan section 1.1 allows the line "first multisig-owned portfolio on Percolator's mainnet deployment" only after G-P1's owner scan finds no other off-curve owner. The 0:52 beat has room for 20 words and the three sentences above use 18, so the line does not go in the first 60 seconds. When `proof/gates/p1.json` records the scan with no other off-curve owner, it may replace the last sentence of the 0:52 beat: "Open source. Every signature is on the Proof page, with the first multisig-owned portfolio on Percolator's mainnet deployment." (18 words). The portfolio it names belongs to a rig vault (G-P1 runs on R1; R-04 runs on the rehearsal squadron), so the caption names that squadron.

## Differences from the section 1.1 table

| Section 1.1 says | This script | Why |
|---|---|---|
| Alert "Hedge #14" | "Hedge #1" | Ledger, Script amounts to change, row 1 |
| 0:52 Percolator portfolio card with "owner: vault PDA" | Shown only from the rehearsal squadron and named as such | Ledger, Script amounts to change, row 2 |
| 0:42 second position card if Phoenix is live | No Phoenix card | No ledger row leaves a Phoenix position open: R-08 sells 0.01 SOL and buys it back in one proposal. Phoenix stays a venue-table row; R-07 to R-09 signatures go on the Proof page if they ran |
| 0:00 voice of 33 words | 18 words | 33 words do not fit 7 s at 2.6 words per second. The new line also has a source (facts, lines 53 and 60) |
| 0:52 voice of 30 words | 18 words | 30 words do not fit 8 s; the clause "and cannot get a signature for anything the phone did not decode" is dropped |

Word limits in the tables are the beat length times 2.6 words per second, rounded down.

## Claims and their sources

| # | Claim (beat) | Source | Written by |
|---|---|---|---|
| 1 | Squads treasuries sign in browser wallets (0:00) | facts, line 53: the official Squads client is a web app on wallet-adapter; facts, line 60: Squads docs send mobile users to wallet in-app browsers, and no native team-multisig app was found | fact check, 2026-12-04 |
| 2 | The alert is real and names proposal #1 (0:00) | `proof/cut1/demo.json` (create signature of proposal #1); Seeker notification clip in `proof/cut1/captures/seeker/` | QA-12, QA-05s |
| 3 | The planner writes one on-chain proposal from the chosen ratio (0:07) | `proof/cut1/demo.json`: create and first approval of proposal #1 by the Desktop wallet; ledger D-02 | QA-12 |
| 4 | The phone decodes the proposal itself, from two RPC sources (0:22, A) | `docs/security-review/android.md` (signing path review; its final count, `COUNTS4 block=0 high=0 medium=0 low=4`, leaves 4 low findings open; the fix round recorded after it addresses 3 of them and has no review pass); `proof/diff/android.json` (zero decode differences against TypeScript); AGENTS.md, Two paths | QA-03b, QA-02 |
| 4b | The web app decodes the proposal on the phone, from two RPC sources (0:22, B) | `docs/security-review/core.md` (web and core signing path review: nothing open; last fix tested, not re-reviewed); AGENTS.md, Two paths | QA-03a |
| 5 | The key is held in the Seed Vault and signs the approval (0:22, A; B on the Seeker) | `proof/cut1/demo.json`: approval signed by the Seeker key; Seeker approve clip; for B, `proof/mobile-web.json` | QA-12, QA-05s, O-07b |
| 6 | "Simulated as vault" tag on the detail (0:22) | `proof/gates/sim.json` (simulation as the vault returns no error on real endpoints); AGENTS.md, Craft | G-SIM |
| 7 | After the time lock he executes (0:22) | `proof/cut1/demo.json`: execute signature after the 60 s lock; `proof/gates/sim.json` (c): `TimeLockNotReleased` before the lock ends | QA-12, G-SIM |
| 8 | A Jupiter keeper fills the order (0:22) | `proof/cut1/demo.json`: keeper fill signature; `proof/gates/j1.json`: keeper `IncreasePosition4` on a vault request. Simulation: the keeper signs the fill and the vault signs nothing at fill time, fill due within 45 s (p0-simulation, lines 92 to 95) | QA-12, G-J1 |
| 9 | The position belongs to the multisig, not to a trader's wallet (0:42) | `proof/gates/j1.json`: Position owner equals the vault; Explorer shot of the D-02 Position account. Simulation: Position PDA created with owner field = vault (p0-simulation, line 86; `proof/gates/j0.json`) | G-J1, QA-12, G-00 |
| 10 | Net SOL exposure drops from 2.0000 to 0.9976 SOL (0:42) | ledger D-01, D-02; QA-12 checks chain balances against the ledger | QA-12 |
| 11 | Open source (0:52) | `LICENSE` (Apache-2.0) at the repository root; the public repository from O-01a | F-01 |
| 12 | Every signature in this video is on the Proof page (0:52) | `proof/cut1/demo.json` and `proof/cut1/signatures.json`, checked by `npm run verify`; QA-11a matches each signature shown to the file | QA-12, QA-04, QA-11a |
| 13 | Member keys stay on devices; agents only propose (0:52) | `docs/architecture/signing-path.md`, What holds a key (no user key on any server; at most one agent key per squadron, with the Initiate permission only, so it can propose but never approve or execute); `docs/security-review/core.md`; `docs/security-review/agent.md`; AGENTS.md, Two paths and Craft (no server holds a user key; no secret is committed) | QA-03a |
| 14 | First multisig-owned portfolio on Percolator's mainnet deployment (optional, 0:52) | `proof/gates/p1.json`: owner scan with no other off-curve owner. The scan of 2026-12-04 found 28 portfolios, 18 owners, none off-curve (plan section 1.1) | G-P1 |
| 15 | Phoenix and Percolator appear as venues (0:52) | Phoenix: facts, line 21 (the only perps venue the listing names) and line 78 (partner judging the main track); Percolator: facts, line 94 (mainnet deployment, BTC and ETH markets) | fact check, 2026-12-04 |

QA-11a checks each row before submission; a row whose proof file lacks the signature or result named here takes its beat out of the cut rather than shipping without a source.
