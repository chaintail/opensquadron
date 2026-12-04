# Cut 3 video: script and shot list

Video for the CoinGecko Long Tail submission, AI Agents track (tag `v0.3.0-coingecko`). The listing allows at most 3 minutes (facts, line 45); this script runs 2:25. The first 60 seconds follow the table of plan section 1.3 beat for beat. Five more beats follow, for the listing's judging points: CoinGecko data at work, the agent's second duty, Solana integration, execution and design (facts, line 46).

The video opens on CoinGecko data: its first frame is the Policy screen (S23) with CoinGecko prices and pool depth and the line "Powered by Coingecko API". No title card comes before it.

## Sources

- **Amounts.** Every amount comes from `docs/video/demo-ledger.md` (the ledger), cited by row id. The video shows the Cut 3 rows of the demo squadron: the refusals D-14, the agent's sale D-15 (proposal #12), its pending second tranche D-17 (proposal #13) and the contractor payment D-18 (proposal #14). The ledger's "Script amounts to change" list has two Cut 3 rows, the 5 USDC payment and the 3 tranches; both read "No change", and this script keeps both.
- **Claims.** Every spoken or on-screen claim cites a proof file in `proof/`, a line of the fact check of 2026-12-04 (`research/facts.md` in the plan folder, cited as "facts, line N"), or the signing check in `packages/txcheck/README.md`. The claim table at the end lists each one with the task that writes its proof file.
- **Simulation results.** The mainnet-fork simulations of 2026-12-04 (`plan/tests/p0-simulation.md`, `p0b-simulation.md`, `x0-simulation.md`) cover the perps venues, not the agent. This script cites none of them; the standing short on the Policy screen is the Cut 1 position, already on chain (ledger D-04, D-07, D-13).
- **Attribution.** The line and link come from `docs/listings/coingecko-attribution.md`, section 3: the text "Powered by Coingecko API", linked to https://www.coingecko.com/en/api/, once per section, under the figures that use CoinGecko data.

## Amounts on screen (ledger rows D-12 to D-18)

| What the screen shows | Value | Ledger |
|---|---|---|
| Vault 0 before the agent's sale | 1.3956 SOL, 56.279 USDC, 245.0 LT | D-14 (no change from D-13) |
| Standing short before and after | 0.70 SOL on 43.40 USDC of collateral; hedge ratio 50.2%, inside the 0% to 75% band | D-13; Working policy values, Hedge ratio band |
| NAV at the reference prices, before the sale | 305.60 USDC | End state, long-tail paragraph |
| Long-tail share of NAV, before the sale | 8.0% | End state, long-tail paragraph |
| Single-asset cap | set by the Cut 3 policy between 5.3% and 8.0%, so it shows a breach before the sale and a pass after tranche 1 | End state, long-tail paragraph |
| Second breach on the Policy screen | the rule the Cut 3 policy chooses (for example the runway floor); not the hedge band, which holds at every row | End state, long-tail paragraph |
| Liquidity-adjusted value of the 245.0 LT | computed by the app beside the mark value; the ledger fixes no figure, so neither voice nor caption names one | none |
| Agent's rent float | 0.10 SOL sent to the agent key (proposal #10) | D-12 |
| Agent's approve and execute attempts | both fail with Squads `Unauthorized`; no amount moves | D-14 |
| Sale plan in the run log | 245.0 LT in 3 tranches of 81.7 LT, about 8.17 USDC each at the sizing price | Script amounts to change, last row |
| Quoted price impact of one sale | 2.0% | Basis, Long-tail token; Basis, Pool-impact cap |
| Pool-impact cap | 1.0% per swap | Basis, Pool-impact cap |
| Tranche 1 (proposal #12) | sell 81.7 LT for 8.101 USDC; impact 0.8% | D-15 |
| Vault 0 after tranche 1 | 64.380 USDC, 163.3 LT | D-15 |
| Long-tail share of NAV after tranche 1 | 5.3% (NAV 305.54 USDC) | End state, long-tail paragraph |
| Tranche 2 (proposal #13) | sell 81.7 LT for 8.101 USDC; left Pending | D-17 |
| Contractor payment (proposal #14) | 5.00 USDC; vault 0 from 64.380 to 59.380 USDC | D-18 |
| Who creates and signs the payment | The agent key creates it (the press-and-hold sends the confirm code; the key is propose-only and pays the proposal rent and fee from its float); the Desktop wallet and the Seeker key approve; the Seeker key executes after the 60 s lock | D-18; plan section 3.8 |
| Time lock | 60 s, threshold 2 | Basis, Time lock |

- USD figures move with the SOL and long-tail prices at recording. The native amounts (SOL, USDC, LT, tranche count) are what the ledger fixes. The LT rows use the ledger's sizing price of 0.10 USDC and impact of 2.0%; when the ledger is rerun with the token G-LT1 chooses, the take uses the new D-10 to D-17 figures, and QA-11c checks the voice against them.
- Who signs (ledger D-15): the agent key creates with memo `agent:<runId>`; the Desktop wallet and the Seeker key approve; the Seeker key executes after the 60 s lock.

## Shot list and voice

Footage: web captures from WEB-27 and QA-07a (`proof/cut3/core/`), Explorer tabs on the signatures in `proof/cut3/core/refusals.json`, Seeker clips from the owner's sitting O-17, the ChatGPT recording from O-18 (`proof/cut3/mcp/`), Android captures from A-24 and the iPhone recording from O-19b (`proof/cut3/ios/`).

| Video time | On screen | Voice | Words (limit) |
|---|---|---|---|
| 0:00 to 0:08 | First frame: S23 Policy of the demo squadron. CoinGecko prices and pool depth, "Powered by Coingecko API" under them. The long-tail row: 245.0 LT, its liquidity-adjusted value beside its mark value, 8.0% of NAV. Two rules in breach: the single-asset cap and the second rule the policy chooses. The hedge band row passes at 50.2%. | "This treasury breaks its own policy. CoinGecko prices and pool depth show by how much." | 15 (20) |
| 0:08 to 0:20 | S12 Members: the agent row reads "Propose" only, read from chain. Explorer: the agent key's approve and execute attempts of row D-14, each failed on chain with `Unauthorized`. | "The agent is a member of the multisig, the shared wallet. It can propose. It can never approve or execute. The Squads program enforces that, not a prompt." | 28 (31) |
| 0:20 to 0:30 | S24 Agent run: trigger (single-asset cap breach), inputs with provider, age and endpoint (CoinGecko price, CoinGecko pool reserves, vault balances read from chain), policy version hash. Calculation: one sale of 245.0 LT quotes 2.0%, over the 1.0% cap; "pool-impact cap binds, 3 tranches" of 81.7 LT, 0.8% each. Option chosen, its reason, the link to proposal #12. | "CoinGecko pool data shows how much the pool can take. One sale moves the price 2%. The policy allows 1%. The agent sells in 3 parts." | 26 (26) |
| 0:30 to 0:45 | Seeker lock screen: alert "Agent proposal: Swap to USDC" for proposal #12. S10 detail: proposer "agent" with its "Propose" chip; the decoded sale of 81.7 LT to USDC; "Simulated as vault"; "Why" panel with the rule, the numbers (8.0% against the cap, 2.0% against 1.0%, 3 tranches) and their sources; intelligence panel "Pass". S11: hold to approve, Seed Vault. Jump cut to the time-lock chip near 0:00, hold to execute, executed with its signature. Cut to S23: the single-asset row turns to Pass at 5.3%. | "The signers get the proposal on their phones. The "Why" panel shows the rule, the numbers and their sources. Hold to approve. After the 60 second time lock, it executes. The token is back under its cap." | 37 (39) |
| 0:45 to 0:60 | ChatGPT with the OpenSquadron connector: the owner types "Pay the contractor 5 USDC." Draft card C4: the decoded transfer of 5.00 USDC and its verdict. Press and hold "Submit proposal". The proposal (#14) opens in the web app with its create signature; the Seeker shows its alert for approval. | "In ChatGPT: pay the contractor 5 USDC. ChatGPT can only draft. A person presses and holds to submit. The proposal is now on Solana, and the signers' phones ask for approval." | 31 (39) |
| 0:60 to 1:15 | S10 of proposal #14 with the agent's audit: each check, its verdict as the app renders it, its inputs and their sources. The alert that carried the audit to the signers. The audit entry in S24. | "The agent also checks every new proposal, from any member. It runs the same price and size checks, and sends the result to the signers before they sign." | 28 (39) |
| 1:15 to 1:35 | Seeker, Android app: the Agents tab (S22 card: "Propose", state, duties, mode, last run, proposals created, SOL left for rent) and S10 of the pending tranche 2 (proposal #13) with its "Why" panel. iPhone, OpenSquadron from TestFlight: the proposal that `proof/cut3/ios/` records, decoded, with the same title and lines as the web app. | "Tranche 2 waits for the signers. Android shows the agent and its reason. The iPhone app shows it too. Each phone decodes the transaction itself, from 2 separate Solana connections." | 30 (52) |
| 1:35 to 1:55 | Terminal: `npm -w @opensquadron/txcheck test` passing, the guard tests in view with the refusal codes `agentVoteForbidden` and `agentExecuteForbidden`. Cut back to the Explorer tab of the D-14 `Unauthorized` failures. | "Two locks hold the agent. First, our signing check reads the exact transaction before the agent key signs. An approval or an execute is refused right there. Second, the Squads program refuses it on Solana, as you saw." | 38 (52) |
| 1:55 to 2:10 | S17 Data sources: the CoinGecko rows with endpoint, last live call, status, latency and cache age, the CoinGecko logo with "Data powered by" linked to the API page. S06 Assets: the long-tail row, mark value and liquidity-adjusted value side by side, source and age on each price. | "Every number shows its source and its age. Prices and pool depth come from the CoinGecko API. A token with a small pool shows 2 values: its market value, and what a sale into its pool would bring." | 38 (39) |
| 2:10 to 2:25 | The public repository: `LICENSE`, the README headings "How CoinGecko API is used" and "How Solana is used", `proof/cut3/core/`. Terminal: `npm run verify` passing on it. Last frame: the cut's own URL and the repository link. | "Open source. It runs from the README. Every signature in this video is in the repo, checked against Solana by one command." | 22 (39) |

Word limits are the beat length times 2.6 words per second, rounded down, as in the Cut 1 script. The total of 2:25 leaves 35 s under the listing's 3 minutes for pauses and the last frame; L-03c checks the final file with ffprobe.

### Voice notes for the reader

- Read "2%" as "2 percent", "#12" as "number 12", "USDC" as "U S D C", "multisig" as "multi-sig", "TestFlight" as written.
- Each sentence is one breath. Pause at every full stop.
- Read "the "Why" panel" with a small stress on "Why": it is the name of the panel.

## Takes

| Situation (plan reference) | Change to the footage | Change to the voice |
|---|---|---|
| O-17 misses its latest moment (Sun 2026-12-13 10:00 ICT / Sat 22:00 ET): Cut 3 proof and video use the rehearsal squadron | Every beat on the rehearsal squadron, captioned with its name; amounts from the table below | none |
| O-23 misses its latest moment (Mon 2026-12-14 14:00 ICT / Mon 02:00 ET; ledger, Owner steps the demo rows need) | 0:45 to 1:15 run on the rehearsal squadron (R-22, proposal #17), captioned with its name; the rest stays on the demo squadron | none; the amount is 5 USDC on both squadrons |
| The Cut 2 swaps were not run on the demo squadron (O-22 ran without swaps, or did not run; ledger, Long-tail buy depends on the Cut 2 swap) | The demo vault gets its 245.0 LT by the second form of O-06b, so no swap proposal precedes the float. Amounts from rows N-07 to N-14 (O-22 ran without swaps) or M-05 to M-12 (no sitting): vault 0 before the agent's sale 1.8976 SOL, 16.344 USDC, 245.0 LT; standing short 0.95 SOL on 43.42 USDC, 50.1%; float proposal #6 (N) or #4 (M); tranche 1 #7 (N) or #6 (M), 64.380 becomes 24.445 USDC; tranche 2 #8 (N) or #7 (M); contractor payment #9 (N) or #8 (M), 24.445 to 19.445 USDC; long-tail share of NAV 7.4% before tranche 1 and 4.9% after (NAV 330.95 and 330.88 USDC), so the single-asset cap sits between 4.9% and 7.4% | none |
| The run record quotes a different impact for one sale (another token, or a rerun ledger) | The run log as recorded | 0:20: the run record's figures for one sale, the cap and the tranche count, rounded to whole percent |
| G-MCP1 fails or O-18 misses its moment: MCP shown in another MCP client in local mode | 0:45: that client, captioned with its name | "In ChatGPT" and "ChatGPT can only draft" name that client. The last sentence stays only if `proof/cut3/mcp/` or `proof/cut3/core/` records the proposal its press-and-hold created; otherwise the beat ends at "A person presses and holds to submit." (18 words) |
| iOS leaves Cut 3 (its own cut line, plan section 6.15) | 1:15: Android only | "Tranche 2 waits for the signers. Android shows the agent and its reason. The phone decodes the transaction itself, from 2 separate Solana connections." (24 words) |
| iOS shown from the simulator (O-14 fallback) | 1:15: the iOS simulator, captioned as such | none |
| Android Agents tab not in the Cut 3 build (A-24 not merged) | 1:15: the web app at 390 px in the wallet browser on the Seeker, then the iPhone | "Android shows the agent and its reason" becomes "The phone shows the agent and its reason" |
| G-LT1 names no token, or G-S1 finds no swap path | Not recordable from this script: the agent's sale becomes a SOL concentration case or a hedge, which needs new ledger rows first | Rewritten once the ledger has the rows |

## Rehearsal squadron amounts (when O-17 misses its latest moment)

| What the screen shows | Value | Ledger |
|---|---|---|
| Vault 0 before the agent's sale | 0.3176 SOL, 29.515 USDC, 98.0 LT; short 0.18 SOL on 10.98 USDC | R-18 |
| Long-tail share of NAV before and after tranche 1 | 10.7% to 7.1% | End state, long-tail paragraph |
| Agent's rent float | 0.05 SOL (proposal #14) | R-16 |
| Agent's approve and execute attempts | both fail with Squads `Unauthorized` | R-18 |
| Tranche 1 (proposal #15) | sell 32.7 LT for 3.241 USDC; impact 0.8% | R-19 |
| Vault 0 after tranche 1 | 32.756 USDC, 65.3 LT | R-19 |
| Tranche 2 (proposal #16) | sell 32.7 LT for 3.241 USDC; left Pending | R-21 |
| Contractor payment (proposal #17) | 5.00 USDC; vault 0 from 32.756 to 27.756 USDC | R-22 |
| Hedge ratio | 56.7%, inside the 0% to 75% band | R-16 to R-22 |

In ledger R-19, Voter 1 and Voter 2 approve and Voter 2 executes. When the Seeker key or the iPhone wallet key signs in a voter's place, only the signer-fee column moves; the vault columns stay as above.

## Recording notes

- The attribution line stays in frame in every shot that shows a CoinGecko figure: S23, S24, the "Why" panel, S06, S17 and card C4 when it shows one. One line per section, never on a figure from another provider (attribution file, section 3). A screen that shows a CoinGecko figure without the line is a finding for D-06d before recording, not a shot to use.
- The 60 s time lock does not fit the 0:30 beat. The jump cut keeps the countdown chip in frame on both sides; no frame shows a state the chain has not reached.
- The Explorer shots of 0:08 and 1:35 are the two D-14 failures listed in `proof/cut3/core/refusals.json`. The proof tool builds them outside the agent runner, so the signing check never sees them, and sends them with preflight off so the failures land on chain (ledger D-14). The voice at 1:35 says so in order: the check first, the program as the second lock.
- The decoded sentences on S10 and C4 are rendered from `packages/decode/src/words/wording.json`; the script does not fix their words, and no voice line quotes them.
- No voice line names the liquidity-adjusted value, the liquidation price or a USD figure: the ledger fixes none of them at the recording price.
- The voice never says the agent decides alone: it proposes, and two people sign. Agent approval and execution are not in Cut 3 (plan section 1.3).

## Differences from the section 1.3 table

| Section 1.3 says | This script | Why |
|---|---|---|
| 0:08 voice "The agent is a member of the multisig." | "...a member of the multisig, the shared wallet." (28 words) | The reader's text gives each term its plain meaning; 28 words fit the 31-word limit |
| 0:20 beat has no voice | 26 words on the pool data and the 3 tranches | The amounts are ledger D-15 and Basis; the beat needs a line for a judge who does not read the log |
| 0:30 "The policy screen turns to pass." | The single-asset row turns to Pass at 5.3%; the voice says "The token is back under its cap." | The ledger fixes only that the single-asset cap passes after tranche 1. The second breach clears only if the Cut 3 policy sets its rule so that tranche 1's 8.101 USDC clears it (End state paragraph); if it does, the whole screen shows Pass and the voice still holds |
| 0:45 "the proposal exists on chain" | "The proposal is now on Solana" | Same fact, in plain words |
| The table ends at 0:60 | Five more beats to 2:25 | The listing allows 3 minutes and judges the data, the agent and the build; each beat has its own claims below |

## Claims and their sources

| # | Claim (beat) | Source | Written by |
|---|---|---|---|
| 1 | CoinGecko prices and pool depth on the Policy screen, attributed (0:00) | `docs/listings/coingecko-attribution.md`, section 3; WEB-18 acceptance (attribution visible on S23); the inputs of the run record in `proof/cut3/core/`, provider CoinGecko | G-CG1, WEB-18, QA-07a |
| 2 | The treasury breaks its own policy, two rules in breach (0:00) | ledger, End state (long-tail 8.0% of NAV before tranche 1; second breach chosen by the policy); the Policy capture of WEB-27 | L-11, WEB-27 |
| 3 | The long-tail position shows a liquidity-adjusted value beside its mark value (0:00, 1:55) | RISK-03 table test: a holding of 10% of pool reserves is valued below its mark value | RISK-03 |
| 4 | The agent is a member and can only propose, read from chain (0:08) | facts, line 57 (an Initiate-only member can create a transaction and proposal, and cannot approve or execute); `proof/gates/ag1.json`; QA-07a: the agent key shows Initiate only on chain | G-AG1, QA-07a |
| 5 | Its approve and execute attempts failed on chain with `Unauthorized` (0:08) | `proof/cut3/core/refusals.json` (R2, the rehearsal squadron and the demo squadron); ledger D-14 and R-18 | QA-07a |
| 6 | The Squads program enforces it (0:08) | facts, line 57 (permission checks in the program source); facts, line 52 (the deployed program is immutable) | fact check, 2026-12-04 |
| 7 | The agent sizes the sale from CoinGecko pool data: one sale 2%, cap 1%, 3 tranches (0:20) | the run record of proposal #12 in `proof/cut3/core/`; ledger Basis and D-15; plan section 3.7, step 4 | QA-07a, L-11 |
| 8 | The signers get the proposal on their phones, with the "Why" panel's rule, numbers and sources (0:30) | WEB-23 and A-18 acceptance; the Seeker clips of O-17; `proof/cut3/core/` | WEB-23, A-18, QA-07a |
| 9 | Approved, then executed after the 60 s time lock (0:30) | `proof/cut3/core/`: create by the agent key, two approvals, execute of proposal #12; ledger D-15 | QA-07a |
| 10 | The token is back under its cap (0:30) | ledger, End state: 8.0% before tranche 1, 5.3% after; cap set between them | L-11, QA-07a |
| 11 | ChatGPT can only draft; a person presses and holds to submit (0:45) | plan section 3.8 (`submit_proposal` is app-only; the confirm code reaches the server only through the card's press-and-hold); G-MCP1 result; `docs/security-review/agent.md` (confirm-code flow) | G-MCP1, QA-03c |
| 12 | The proposal is on Solana and the signers' phones ask for approval (0:45) | `proof/cut3/mcp/`: the proposal created by the press-and-hold; ledger D-18 or R-22 | QA-07b |
| 13 | The agent checks every new proposal from any member and sends the result to the signers (0:60) | plan section 3.7, auditor duty; the audit entry for proposal #14 in the run records of `proof/cut3/core/` | AGT-02, QA-07a |
| 14 | Android shows the agent and its reason (1:15) | A-24 captures of the intelligence verdict and the agent's reason on live rehearsal proposals | A-24 |
| 15 | The iPhone app shows it too (1:15) | `proof/cut3/ios/`; I-09: the proposal decodes to the same title and lines as the web app | QA-07c, I-09 |
| 16 | Each phone decodes the transaction itself, from 2 separate Solana connections (1:15) | AGENTS.md, Two paths; `docs/security-review/android.md`; `proof/diff/android.json` and `proof/diff/ios.json` (zero decode differences against TypeScript) | QA-03b, QA-02, QA-02b |
| 17 | The signing check reads the exact transaction before the agent key signs and refuses an approval or an execute (1:35) | `packages/txcheck/README.md`: `assertProposalOnly` reads only the transaction bytes and gives any vote `agentVoteForbidden` and any execute `agentExecuteForbidden`, even when declared honestly; its tests `test/guard.test.ts` and `test/acceptance.test.ts`; AGT-04 guard wiring; `docs/security-review/agent.md` | SQ-08, AGT-04, QA-03c |
| 18 | The program refuses it on Solana, as you saw (1:35) | claim 5 | QA-07a |
| 19 | Every number shows its source and its age (1:55) | AGENTS.md, Exact decimals (every market value is a `Reading` with its source, age and endpoint); S17 last live call per endpoint | WEB-17 |
| 20 | Prices and pool depth come from the CoinGecko API (1:55) | the inputs of the run records in `proof/cut3/core/`; S17 capture with the CoinGecko calls | QA-07a, WEB-17 |
| 21 | Open source (2:10) | `LICENSE` (Apache-2.0) at the repository root | F-01 |
| 22 | It runs from the README (2:10) | `tools/proof/readme-run/`: clone, install, `npm run verify -- --offline`, server and web start | QA-08 |
| 23 | Every signature in this video is in the repo, checked against Solana by one command (2:10) | `proof/cut3/core/`, `proof/cut3/mcp/`, `proof/cut3/ios/`, checked by `npm run verify`; QA-11c matches each signature shown to the files | QA-07a, QA-07b, QA-07c, QA-11c |

QA-11c checks each row before submission; a row whose proof file lacks the signature or result named here takes its beat out of the cut rather than shipping without a source.
