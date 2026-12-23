<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/ui-tokens/brand/mark-night.svg"><img src="packages/ui-tokens/brand/mark.svg" height="84" alt="OpenSquadron"></picture></p>
<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="packages/ui-tokens/brand/wordmark-night.svg"><img src="packages/ui-tokens/brand/wordmark.svg" height="30" alt="OpenSquadron"></picture></p>

<h3 align="center">Open source interface for Solana multi-sig.</h3>

<p align="center">Desktop and mobile. A public good by <a href="https://tryfolio.io">Folio</a>.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat"></a>
  <a href="#mainnet-proof"><img alt="Solana mainnet" src="https://img.shields.io/badge/Solana-mainnet-9945FF?style=flat&logo=solana&logoColor=white"></a>
  <a href="#architecture"><img alt="Squads v4" src="https://img.shields.io/badge/Squads-v4-111111?style=flat"></a>
</p>

<p align="center">
  <a href="https://app.opensquadron.com/agent"><b>Try the treasury agent</b></a> ·
  <a href="https://app.opensquadron.com">Open the app</a> ·
  <a href="https://shared.claude.do/public/opensquadron-pitch.mp4">Watch the video (3 min)</a> ·
  <a href="https://shared.claude.do/public/opensquadron-technical-walkthrough.mp4">Product walkthrough</a> ·
  <a href="https://opensquadron.com">opensquadron.com</a> ·
  <a href="#mainnet-proof">Proof on mainnet</a> ·
  <a href="#technical-reference">Technical reference</a>
</p>

---

## A treasury agent for Squads multisigs

A team sets a rule, for example "no more than 45% of the treasury in SOL" or "at least 12 months of stablecoin runway". The agent reads the vault on Solana, the prices on Jupiter and the pools on DexScreener. When a rule is broken, it works out how much to sell without moving the pool too far and drafts the swap as a Squads proposal. Members vote and execute. The agent's key can do neither, and the Squads program enforces that.

**Try it in 30 seconds: [app.opensquadron.com/agent](https://app.opensquadron.com/agent).** No wallet needed.

1. The page opens on six real mainnet transactions. In two of them, Squads refused the agent's key when it tried to vote and to execute.
2. Choose **Simulator**. The example vault holds 1,000 SOL and 25,000 USDC, priced live by Jupiter. SOL is over the limit, so you see the proposed sale.
3. Raise the SOL limit to 95%. The agent holds.
4. Return the SOL limit to 45% so you can see the proposed sale again. Lower the pool impact limit to 1 basis point and compare the number of steps.

| Proposed sale | Pools behind the size | Squads refuses the agent's key |
| --- | --- | --- |
| [![Proposed sale](docs/video/agent/proposal.png)](docs/video/agent/proposal.png) | [![Direct pools](docs/video/agent/pools.png)](docs/video/agent/pools.png) | [![Squads refusals](docs/video/agent/refused.png)](docs/video/agent/refused.png) |

### What runs today

| Part | What it does | State |
| --- | --- | --- |
| **Simulator**, `/agent` | Runs the agent's [sizing code](packages/agent/src/tools/rebalance.ts) on example balances with live market data, in your browser. It creates no proposal. | Public page |
| **Hosted agent**, [`packages/agent`](packages/agent) and [`agent-host`](apps/server/src/agent-host) | Every 60 seconds, and when the watcher sees a change, it checks its own permissions on two RPC endpoints, reads the vault, evaluates the policy the members signed, sizes a sale or a hedge, and submits one proposal. It respects a daily limit, does not repeat an open proposal and keeps a log of every run. | In the server, off until the operator adds a key and lists the squadron. No squadron is enabled on app.opensquadron.com today. |
| **Draft check**, [`tools/agent`](tools/agent) | Takes the same steps on a real squadron once and stops at an unsigned proposal. | Run on 16 December 2026 |

In the [recorded draft check](tools/agent/draft-2026-12-16.json), our mainnet vault held 48.1% SOL against a 45% limit. The agent code read 3 balances, 3 CoinGecko prices and the pools, and drafted one proposal: sell 0.033314683 SOL for at least 1.841431 USDC. The draft passed the guard that allows proposals and nothing else. Nothing was signed or sent. The limit came from the command line, not from a policy signed by members.

Fixed rules decide whether to act and how much to sell. The hosted agent can ask a language model to choose among [eligible options](packages/agent/src/tools/options.ts) and explain its choice. If no model is configured or the choice is invalid, the [selector](packages/agent/src/llm/choose.ts) follows rule order. The [runner](packages/agent/src/runner/runner.ts) checks the choice against policy before drafting. The browser simulator runs without a model.

### Where market data comes from

The agent proposes nothing without fresh prices and pools. All of these sources are free, and only CoinMarketCap needs a key.

| Source | Used for |
| --- | --- |
| CoinMarketCap, when the server has a key | Prices, checked first, and token security and holder checks |
| Jupiter, then the Pyth oracle on Solana | Prices without a key, and the 24-hour change |
| [DexScreener](https://docs.dexscreener.com/api/reference) | Pool reserves, which set the largest sale within the impact limit |

There is no price history, so there is no dollar value at the time of an old payment. The simulator counts only direct SOL/USDC pools. It stops when a reading is more than a minute old. Every screen with this data shows the source and the time. The result is an estimate. A real swap also needs a fresh route and a minimum output.

### How Solana is used

- **Squads v4 holds the money.** The agent's key is a member with the Initiate permission only. It can create a proposal. On mainnet, Squads refused its [vote](https://solscan.io/tx/Z4XW5p4TrLE5iRYqkHYFnsiUvGBSX8f4rPrcZXwXXQMAoh7CEFEQ4PPo7LLS1wuAJ9KKaWwQH7pP6txDh7RTqDy) and its [execution](https://solscan.io/tx/3YVD4aWMgsscxSAGbf9a9QJskJE7d8yyghyoPiuoHHoQJ3R6rfFNuH37dDthXfkASyTi5J9hVsdfFbjxFjK4KQvD).
- **The full path ran on mainnet.** On 4 December our test script used the agent's key to [create a hedge proposal](https://solscan.io/tx/4sb1Ezwczk8bpk6jc4aVbhSH2KHyP4CcLSeAwYurHeJhiaQEgjDFMvTEATj1fsLBNDnZFXt7Ke3J9gW5evuJPhp5). Two members approved it and [one executed it](https://solscan.io/tx/3brpFT636g4UKSbksfWNXvNyxU9rFjJ4ud4goWugBwuFnuPVywUig1xj4eKRmtF9EeHAwg3XufPEw2CS8UadJLW5) after the time lock.
- **Swaps go through Jupiter.** The proposal carries the route and the minimum output.

### What was built when

OpenSquadron is new. The first commit is from 4 December 2026.

- **4 to 9 December:** the Squads client, transaction decoding, the hedge planner, and the hosted agent with its policy, sizing and permission checks. We entered this version in the Solana Perps and Prediction Markets hackathon on 9 December.
- **14 to 16 December, for CoinGecko's Long Tail hackathon:** the public treasury agent page at `/agent`, the Treasury Brief at `/intelligence`, the keyless local preview, the draft check on a real vault, and fixes to the server, the decoders and the Android app.

## Set it up

You need Git and Node.js 24. This takes no wallet and no API key.

```sh
git clone https://github.com/chaintail/opensquadron.git
cd opensquadron
npm ci
node apps/web/ops/treasury-preview.mjs
```

Open [the treasury agent](http://127.0.0.1:5197/agent) or [the Treasury Brief](http://127.0.0.1:5197/intelligence). The preview gets market data and public account reads from the OpenSquadron API. It forwards no sign-in and no transactions. Stop it with Ctrl+C.

### Run with your own API key

The names of all settings are in [`.env.example`](.env.example). Prices and pools need no key. To add CoinMarketCap, export `CMC_API_KEY` in the terminal first. Then start the API from the repository root.

```sh
HOST=127.0.0.1 PORT=4321 SIWS_ORIGIN=http://127.0.0.1:5173 \
  DATABASE_PATH=:memory: RPC_URL=https://api.mainnet-beta.solana.com \
  npm -w @opensquadron/server start
```

In a second terminal, start the web app and open [the treasury agent](http://127.0.0.1:5173/agent).

```sh
VITE_SERVER_URL=http://127.0.0.1:4321 npm -w @opensquadron/web run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

To repeat the draft check:

```sh
RPC_URL=https://api.mainnet-beta.solana.com READ_RPC_SECONDARY=https://solana-rpc.publicnode.com \
  node tools/agent/draft-check.ts --max-asset 45 \
  --multisig 87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt \
  --agent GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa
```

It loads no key and sends nothing. It drafts only when a holding is over `--max-asset` and the Jupiter route guarantees at least the minimum the agent worked out from market prices. When we repeated the check a few minutes later, the route fell 0.12% short and the agent drafted nothing. To run the hosted agent itself, see [the agent key](#the-agent-key) and the [operations guide](apps/server/ops).

## Treasury Brief

What would a price drop cost a treasury? Open [/intelligence](https://app.opensquadron.com/intelligence), paste a public wallet or vault address, or use our mainnet vault. Pick a holding and a percentage. The page shows each token's share, the loss, and how the holding compares with its largest direct pool. **Copy scenario brief** gives you the figures with their time and a link that loads fresh prices.

Balances come from Solana, including Token-2022 accounts. Prices come from Jupiter or CoinMarketCap and pools from DexScreener, and each figure names its source. A missing or old price is left out of the total. Pool reserves include both sides, so they do not predict what a sale returns. A multisig and its vault have different addresses. Use the vault.

[![Treasury Brief on desktop](docs/video/brief/report.png)](docs/video/brief/report.png)

There is also a [native Android walkthrough](apps/android/README.md) for Seeker.

## Open a squadron

OpenSquadron is an open-source interface for [Squads v4](https://squads.so/) multisigs on Solana. Folio built it to manage shared vaults. Anyone can inspect a squadron using its public address. A connected wallet can take the actions its members have authorized.

- **Start with the vault.** Check the selected vault, token amounts, open positions and proposals waiting for you. Save an address or find squadrons by wallet.
- **Prepare a request.** Send SOL or tokens, review a swap or propose a change to members, permissions or the approval threshold.
- **Review together.** Read the recipients and amounts, compare what the proposal changes and check who can vote or execute. An approved proposal may still have a time lock.
- **Connect a site.** Use the [browser companion](apps/extension/README.md) to bring a supported request into a separate review screen. The site receives the selected vault address and a proposal result.
- **Delegate drafting.** When enabled, an agent can monitor a squadron and prepare proposals. Members keep the votes and execution.

[Run the demo locally](#run-it-locally) to explore without a wallet. This guide describes the source tree. The hosted version, native builds, earlier recordings and mainnet evidence can cover different revisions.

## Vault-owned hedging on Jupiter Perps and Phoenix

A treasury that holds SOL carries SOL risk. The hedge planner shows your exposure and what a short does to it. Pick a ratio to see collateral, leverage, liquidation price, and a 20% SOL drop, then turn it into a proposal. Signers approve, and the vault opens the position on Jupiter Perps or Phoenix. We have opened and closed real positions on mainnet from a Squads vault.

<img src="docs/readme/hedge-planner.jpg" alt="OpenSquadron hedge planner" width="720">

*The hedge planner: pick a hedge ratio, see the collateral, leverage, liquidation price and what a SOL drop does.*

## Review before signing

Open a proposal to see its vault, recipients, amounts and current approval state. The client decodes supported instructions on the device and calls out unknown instructions. Available checks include repeated payments, price differences and trade size relative to liquidity. A missing price or an incomplete read can leave a check unavailable.

<img src="docs/readme/proposal-decoded.jpg" alt="A decoded proposal with approvals and the two-RPC check" width="720">

*Real Jupiter Perps hedges executed from the vault, with both signers' approvals and two RPCs agreeing on the accounts.*

Squads V4 enforces membership, permissions, thresholds and time locks on chain. The [approvals guide](docs/guides/approvals.md) explains how to stop a payment and why changing the time lock can affect payments already approved.

The [transaction format guide](docs/guides/transaction-formats.md) covers legacy, v0 and v1 history, what to do if a record is missing, and which size limit applies when preparing a new proposal.

<img src="docs/readme/members.jpg" alt="Squad members and on-chain settings" width="720">

*Members, threshold, time lock and config authority, read from chain.*

The member's device checks the relevant accounts with two providers. If their reads disagree, it stops the signing flow. The review sheet shows the proposed action before the wallet opens.

<img src="docs/readme/review-sheet.jpg" alt="Review sheet with Hold to approve" width="720">

*The review sheet: the decoded transaction, checked on this device, then hold to approve.*

Opening a proposal, voting on it and executing it are separate actions. Review the current threshold, time lock and permissions on the selected squadron.

## Proof on mainnet

Every transaction in [Mainnet proof](#mainnet-proof) is on Solana mainnet and recorded in a file under [`proof/`](proof), with links to Solscan. `npm run verify` re-checks the annotated signatures under `proof/` against mainnet.

## Project status

The [Android](apps/android) and [iOS](apps/ios) clients are in development. The [mainnet records](#mainnet-proof) describe particular historical flows and the wallets used to run them. Check the [limits](#limits) before interpreting that evidence.

OpenSquadron is an independent project with no affiliation to Squads Labs. It began during the Solana Perps and Prediction Markets hackathon and is licensed under AGPL-3.0-only.

---

# Technical reference

[The problem](#the-problem) · [How a hedge goes through the squadron](#how-a-hedge-goes-through-the-squadron) · [Screens](#screens) · [Architecture](#architecture) · [Mainnet proof](#mainnet-proof) · [Why Solana](#why-solana) · [Run it locally](#run-it-locally) · [Tests and gates](#tests-and-gates) · [Built during the hackathon](#built-during-the-hackathon) · [Limits](#limits) · [License](#license)

## The problem

A group that holds SOL may want to reduce its exposure while keeping funds under shared control. Here the vault owns the position. Members can examine the proposed change and use their existing Squads permissions to decide whether it goes ahead.

## How a hedge goes through the squadron

1. **Overview.** The treasury screen shows the vault's value, its SOL share and what needs the connected member's vote.
2. **Plan.** The hedge planner takes a hedge ratio and sizes a SOL short: notional, collateral, leverage, liquidation price, carry, and net exposure before and after.
3. **Propose.** "Create proposal" writes one Squads vault transaction and proposal that opens the short from the vault on Jupiter Perps. The proposer's first approval goes in the same transaction.
4. **Decode.** Each member opens the proposal. Their client reads the multisig, proposal and vault transaction accounts, and every lookup table they name, from two RPC endpoints on different domains, compares the bytes, decodes the inner instructions on the device and shows them in plain words, tagged "Simulated as vault".
5. **Approve.** The member holds to confirm. The transaction is checked against what was shown before the wallet opens.
6. **Time lock and execute.** After the time lock a member executes. The real execute is simulated first and gates the button. The vault places the Jupiter request by CPI and a Jupiter keeper fills it; the screen follows the settlement from waiting to filled.
7. **Hold and close.** Positions and Risk show the vault-owned short and the net SOL exposure. Close builds a close proposal that goes through the same approve, time lock and execute steps.
8. **Proof.** The Proof screen lists every recorded signature with an explorer link.

## Screens

The web app registers screens by folder under [`apps/web/src/features/`](apps/web/src/features/). Availability depends on the network, the member's role and configured services.

| Area | Screens |
|---|---|
| Wallet and setup | Connect (Wallet Standard wallets, Mobile Wallet Adapter on Android browsers, or watch an address with no key), Settings (network, the RPC endpoint pair, explorer, theme) |
| Squadrons | Squadron list (add by address, link, QR, or "find with my key"), Create squadron, Members, propose a member, threshold or time-lock change, Health checks (for example durable nonces, which keep a signed transaction valid indefinitely) |
| Treasury | Overview, Assets with Receive, Send SOL or SPL tokens as a proposal, Swap, Activity with CSV and JSON export and rent reclaim, Address book |
| Proposals | Proposal list, decoded proposal detail with venue and check panels, the hold-to-confirm sheet for approve, reject, execute and cancel, Import a transaction message as a proposal |
| Hedging | Hedge planner, Positions per venue with Close, Risk (exposure, runway, stress table), Market (prices with source and age) |
| Connections | Apps, Notifications, AI apps and connected sessions, Agents, runs and briefings |
| Governance | Policy, spending limits, members and permissions |
| Records | Proof and the public read-only squadron view |

## Architecture

- The signing flow decodes the actions presented for review on the member's device. It uses two independent RPC providers for account checks. The member's wallet holds their signing key.
- Balances, risk, market data and notifications are derived views. The browser and server use shared packages to calculate them. Available views depend on configured data sources and their freshness.

### Before a member signs

- **Two endpoints must agree.** `readVerified` in [`packages/solana`](packages/solana) reads the multisig, proposal and vault transaction accounts, and every lookup table they name, from two endpoints and compares the bytes. The two must be on different registrable domains (`checkEndpointPair` in [`packages/solana/src/domains.ts`](packages/solana/src/domains.ts)). A mismatch is a stop that cannot be acknowledged.
- **The device decodes the transaction.** [`packages/decode`](packages/decode) turns the stored inner message into decoded actions: System, SPL Token, Token-2022, associated token accounts, ComputeBudget, Memo, Squads config actions, Jupiter Perps, Phoenix and Percolator. Squads addresses are re-derived locally. One wording table feeds every client.
- **Unknown means no.** An instruction no decoder knows is shown raw and flagged `UNKNOWN_PROGRAM`; approve and execute are blocked for that proposal.
- **Last check before the wallet.** [`packages/txcheck`](packages/txcheck) (`verifyPrepared`) checks the transaction about to be signed against what the member was shown. The wallet receives bytes only after the hold completes.

The order of checks is in [docs/architecture/signing-path.md](docs/architecture/signing-path.md); the overview is in [docs/architecture/overview.md](docs/architecture/overview.md).

### Repository layout

An npm workspaces monorepo on Node 24.

| Part | Where | What it does |
|---|---|---|
| Contracts | [`packages/contracts`](packages/contracts) | Shared types, JSON Schema, OpenAPI document, fixtures. Every other package imports its types from here. |
| Solana client | [`packages/solana`](packages/solana) | RPC with failover, two-endpoint verified reads, balances, lookup tables, simulation, sending, fees. |
| Squads | [`packages/squads`](packages/squads) | Squads v4 reads, proposal builders, config changes, health, discovery, creation, closing. |
| Decode | [`packages/decode`](packages/decode) | Inner message to decoded actions, flags, simulation tags, the wording table. |
| Transaction check | [`packages/txcheck`](packages/txcheck) | `verifyPrepared` and the agent's proposal-only guard. |
| Risk | [`packages/risk`](packages/risk) | Exact decimal maths: net asset value, exposure, hedge sizing, liquidation distance, carry, stress, runway. |
| Venues | [`packages/venues`](packages/venues), [`venue-jupiter`](packages/venue-jupiter), [`venue-phoenix`](packages/venue-phoenix), [`venue-percolator`](packages/venue-percolator) | One `PerpsVenue` registry with conformance tests. Jupiter Perps reads, request builders and keeper settlement tracking; Phoenix market reads and order builders; Percolator portfolio reads and builders over vendored percolator-cli code. A venue trades only when its mainnet gate file records a pass. In the web hedge planner, Jupiter Perps and Phoenix are selectable: Phoenix has a one-time vault setup sheet, opens as a deposit proposal followed by an order proposal, and closes from Positions. Percolator's Round 4 markets settled on 2026-12-07; its row reads "Markets closed" and the adapter does not read Round 5. |
| Market, intel, policy | [`packages/market`](packages/market), [`packages/intel`](packages/intel), [`packages/policy`](packages/policy) | CoinMarketCap, Jupiter and Pyth prices, DexScreener pools; transaction, market and token checks before a signature; treasury policy schema and evaluator. |
| Agent, MCP, swap | [`packages/agent`](packages/agent), [`packages/mcp`](packages/mcp), [`packages/swap`](packages/swap) | A propose-only treasury agent, MCP tools, a Jupiter aggregator route builder. |
| Test kit and vectors | [`packages/testkit`](packages/testkit), [`packages/vectors`](packages/vectors) | LiteSVM harness with mainnet program binaries; golden vectors generated by `@sqds/multisig` and by each venue's own client. |
| UI | [`packages/ui-tokens`](packages/ui-tokens), [`packages/ui-web`](packages/ui-web) | Design tokens (CSS, Kotlin and Swift constants) and the web component kit. |
| Web app | [`apps/web`](apps/web) | React, Vite and Tailwind. Signs through the member's own wallet (Wallet Standard; Mobile Wallet Adapter on Android browsers). Deployed as a static site. |
| Server | [`apps/server`](apps/server) | Self-hostable read path: Sign In With Solana sessions with an on-chain member check, read and market routes, an RPC proxy with a method allow-list, a proposal watcher with Telegram, FCM and webhook notifications, the agent host and the MCP host. Docker Compose files in `apps/server/ops`. |
| Android | [`apps/android`](apps/android) | Kotlin `chaincore` (two-endpoint RPC check, Squads decoders and builders, Jupiter, Phoenix and Percolator decoders), the sign flow logic, a Mobile Wallet Adapter bridge with Seed Vault first, a biometric app lock, a signed release pipeline. |
| iPhone | [`apps/ios`](apps/ios) | Swift `ChainCore` with the same two-endpoint reads and decoders, the app shell, wallet hand-off and sign logic. |
| Tools and proof | [`tools/`](tools), [`proof/`](proof), [`scripts/`](scripts) | Mainnet gate tools, QA harnesses, the proof files below, and `npm run verify`. |

Rules the code follows: money is an exact decimal string and raw token amounts are decimal integer strings; every market value carries its source, its age and the endpoint it came from; `contracts`, `risk` and `policy` have no runtime dependency on other workspace packages; packages import each other by name, never by deep path. Contributor rules are in [AGENTS.md](AGENTS.md).

### The agent key

The server can host a treasury agent for a squadron. Its key is added to the squadron as a member with the Initiate permission only, so the Squads program itself lets it create a proposal and refuses its vote and its execute. The gate run `proof/gates/ag1.json` shows the program refusing that key's approve, reject, cancel and execute on mainnet.

## Mainnet proof

Every transaction below is on Solana mainnet and recorded in a file under [`proof/`](proof). Links go to Solscan. `npm run verify` re-checks the annotated signatures under `proof/` against mainnet.

### Through the deployed web app: open and close a vault-owned Jupiter short, twice

The deployed web app ran the full loop twice on 2026-12-05 on rehearsal squadron `87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt` (vault `H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE`; threshold 2, 60 s time lock). Each run opened a SOL short on Jupiter Perps from the vault and closed it: create, second approval, execute after the time lock, keeper fill, for both open and close. Two runs, 28 of 28 steps, 16 signatures, of which 12 were signed by members through the web app and 4 are Jupiter keeper fills. Position cap 25 USD.

The second run is recorded in [`proof/cut1/signatures.json`](proof/cut1/signatures.json). Across it the vault's SOL balance was unchanged (515,779,659 lamports before and after) and its USDC balance rose by 0.004778 USDC.

| Step | Transaction | What happened |
|---|---|---|
| Open create | [5ZdE7Umf...Lkzwhhkr](https://solscan.io/tx/5ZdE7UmfqD5FCEQHYijv7YY77h9qmeXEoh6KdLN3Mz7con5CrWjjGRtFJnkYG1U9WhbexE1p8MB2DAhKLkzwhhkr) | Member 1 creates the open-short vault transaction and its proposal, with the first approval in the same transaction. |
| Open approve 2 | [s1iZ5r3u...6CGJ7d73](https://solscan.io/tx/s1iZ5r3uPQRG7Cz1FyAxQrJQPnoA7op4hBML5tYihb1XrWccCgwEUPC46xYmDDcjrhFF9TbRHnvAf5G6CGJ7d73) | Member 2 approves; the proposal reaches the 2-of-2 threshold and the 60 s time lock starts. |
| Open execute | [5mLPE48s...AcEMYnre](https://solscan.io/tx/5mLPE48siSQ8tFrYEGX8dMHMqcqjYVPKXfmLzzBEwnooZo1bmPKSs2KNRzKozUmkMKNeMFyAEvRud1EmAcEMYnre) | Member 1 executes after the time lock; the vault places the Jupiter Perps increase request by CPI. |
| Open keeper fill | [4UZgvnrh...1Aft7fjA](https://solscan.io/tx/4UZgvnrhc6e5MafBTaWhY24Tz6Bc74WGUphbG2oiA45amqNzz3kP8BCTiGR9Fd7sTSZZd4DdRWPy79mL1Aft7fjA) | A Jupiter keeper fills the request; the short position belongs to the vault. |
| Close create | [2pQokABn...kqgyBMUh](https://solscan.io/tx/2pQokABnYiHWiNepV41AHFXyDmrkQyx6TX52NYFp7tRXDEKcaGf94YgjFAuqbzzgnXqpVPBHDRbo5NtQkqgyBMUh) | Member 1 creates the close proposal, with the first approval bundled. |
| Close approve 2 | [mtNgekZh...StkgVMdY](https://solscan.io/tx/mtNgekZhEDkqvRPRHK7pkAwdQeSfcD7HzAYYsw8z5kfbXrmcQo6dP9qkFDdnsL54mBiZmf4eyKePYK9StkgVMdY) | Member 2 approves the close. |
| Close execute | [39RpyB7B...6CMYM8Kn](https://solscan.io/tx/39RpyB7Bz1rduvGiAwC1nCvaQBZYc4avEWX68oSt65UvbK3WMBckyHm1txTnxpeCHM28Cp8388FJcEV76CMYM8Kn) | Member 1 executes the close after the time lock. |
| Close keeper fill | [26jYhfvS...yTHpcHbj](https://solscan.io/tx/26jYhfvSGzYDMQXzfRhnXNHfzg4vjjix7mgsoySpe2QaR8erJvGQVTj5xXPNHMidE8ywD9j6r9aRCh9fyTHpcHbj) | A Jupiter keeper fills the close; the vault holds no position. |

The first run's eight signatures are kept in its run journal and are not committed to this repository.

### Through the packages: the same hedge with an Initiate-only proposer

[`proof/ven02.json`](proof/ven02.json), same squadron: an agent key that holds only the Initiate permission proposes, two voters approve, a voter executes after the time lock, and a keeper fills; then the same for the close.

| Step | Transaction | What happened |
|---|---|---|
| `fund-agent` | [38mi2GZb...C2doRjnD](https://solscan.io/tx/38mi2GZbgSadfSVC76vasth2U6nDb1rxE8ag4XrzgsVRPMYPALqG4TcPhoQA8mbfMycZU7nNxeSnnS7eC2doRjnD) | The rig funds the agent key so it can pay for its proposal. |
| `open-create` | [4sb1Ezwc...evuJPhp5](https://solscan.io/tx/4sb1Ezwczk8bpk6jc4aVbhSH2KHyP4CcLSeAwYurHeJhiaQEgjDFMvTEATj1fsLBNDnZFXt7Ke3J9gW5evuJPhp5) | The Initiate-only agent key creates the open-short vault transaction and proposal. |
| `open-approve-1` | [2YHQh2rc...ij5W9CT4](https://solscan.io/tx/2YHQh2rcBF5xuP3pPJGLajP378DbgEamWeZwdNSAuSKC3kAf3dhSqc4H4yQ4Jyn3tZmW9dWapeGHauhXij5W9CT4) | Voter 1 approves. |
| `open-approve-2` | [3j9A3c4K...4uZ83SQM](https://solscan.io/tx/3j9A3c4KR2Vce8t8QU5q7fMh6gGZwUMuZhAzctUq4vYq8w4riRMNr6xeN4FD3t9P9avpo7NKbNXcpKgd4uZ83SQM) | Voter 2 approves, reaching threshold 2. |
| `open-execute` | [3brpFT63...8UadJLW5](https://solscan.io/tx/3brpFT636g4UKSbksfWNXvNyxU9rFjJ4ud4goWugBwuFnuPVywUig1xj4eKRmtF9EeHAwg3XufPEw2CS8UadJLW5) | Voter 1 executes after the 60 s time lock; the vault places the Jupiter request by CPI. |
| `close-create` | [29Mj5Q8P...9LHZQv27](https://solscan.io/tx/29Mj5Q8PfUVGpvLRbPbrfkhE1moZf3xhQdfQm5cbu1z2suqdq6VjT6ne6ThHsX5VSu4kNLxaerPmY1FZ9LHZQv27) | The agent key creates the close proposal. |
| `close-approve-1` | [5akLTsaS...3L5yTFB3](https://solscan.io/tx/5akLTsaSCotGL6xewLeteXS28ERr8PxXsyLH7a1dg5yy2U81Ew7Jj3pg8cfkpyCki4MQjcPLvgh1Q1Ev3L5yTFB3) | Voter 1 approves the close. |
| `close-approve-2` | [5M6uYTa8...qkw1UQzb](https://solscan.io/tx/5M6uYTa8SB5tMGzj163hf4RtZFse45SWCi31KchPTHwKaAoSWhn3jatqqkEExFVSkXNx83bgWczkkiNqqkw1UQzb) | Voter 2 approves the close. |
| `close-execute` | [CTPARkRZ...gSsYrnAB](https://solscan.io/tx/CTPARkRZ8d2uVqqoEF65ZWZAfKctAkG6XgZFAK2Q1RMpx96zjvyAt4rYTwWV8dWDQ8PpR9ZjUGbmhgZgSsYrnAB) | Voter 1 executes the close after the time lock. |
| `open-keeper-fill` | [4kEYaN95...axGpCNfs](https://solscan.io/tx/4kEYaN95zDFLLxAfKjd4hDPq3Cpbq9gPzR6p1yNuqoHBi7H3Z9NCcW5W2SGXhWvKUYCiW34ptv3mwYUuaxGpCNfs) | A Jupiter keeper fills the open request. |
| `close-keeper-fill` | [3TaCZzcA...DajNSDam](https://solscan.io/tx/3TaCZzcApUejFHJJRf4Tt24e3tWqGuYCLNcHn2NfqDoTrJhrXedkU3sWfTZkcc9Wasg4QBCYgLYBVSzpDajNSDam) | A Jupiter keeper fills the close request. |

### Phoenix: a vault deposits, sells SOL, closes and withdraws

[`proof/ven07.json`](proof/ven07.json), squadron R1 (`3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi`). Each vault transaction is created, approved, executed and closed for rent.

<details>
<summary>23 transactions</summary>

| Step | Transaction | Result |
|---|---|---|
| `fund` | [3imgqFem...tjLomv9Z](https://solscan.io/tx/3imgqFemnePqs6cAG8yEGdcb9oGjMWK2MLt3Sg5pJveYVnebWMDvsvqWDrXTxLemkkFQRPdUmw6RxoHBtjLomv9Z) | confirmed |
| `deposit-create` | [5hHbNNhA...U5pbEUYp](https://solscan.io/tx/5hHbNNhAXmickySWr1Zr22b8HFtTnKXAUeed7Jk3DYRoPsRLfmHynNB1xVgmQ1YnNTEcfiezWbt6U4HNU5pbEUYp) | confirmed |
| `deposit-approve` | [v3iMSpT3...kn9pBgUf](https://solscan.io/tx/v3iMSpT3ft5YSzHC5RzAfSt1EhPQViNoChojVuTtKT1eNTGAHK6Z6vdbg6g8xKo58wRUqeBXvfShvFgkn9pBgUf) | confirmed |
| `deposit-execute` | [5vG628xh...a1CvnbVk](https://solscan.io/tx/5vG628xhmJQjsAHu7hUqgR5Vo5TuZZoegoUqvpHpXnGVbnggyGGhxHzeovPW8SSjqqmzJLdrBiAUUjQoa1CvnbVk) | confirmed |
| `deposit-close` | [53RbqVvB...dk3oCVxD](https://solscan.io/tx/53RbqVvBrSLUF4Dfvg9bfqRcFdi8UTZ44yqxhZK6qL4qpwpao7w1sites2WMkkLoydSdRyfUq1wnZoc7dk3oCVxD) | confirmed |
| `open-create` | [3cuUqa6x...QwkYkAho](https://solscan.io/tx/3cuUqa6x2mcjfwWKu54Uq6cpKup7vW3eFZGrh4g39kssJTsMyayPpWRnrSGY4SPN6xYKMMFrmWAfp4PeQwkYkAho) | confirmed |
| `open-approve` | [277R8p8z...rv1eMQ3j](https://solscan.io/tx/277R8p8zL5hUEKriNDh6PQ4skMaFQxBCuFBUKNR2pRgndc5AzPUXCvRuNLHhZm5jdY9YT2CNnCPUibbbrv1eMQ3j) | confirmed |
| `open-execute` | [HYiAKGXK...xtaAug5L](https://solscan.io/tx/HYiAKGXKA94bb2J8nuN599jqXEe7KQFLePyDTH35gih5gBMB6RRQDgjacQKnfGWFgJ41c4n28o2N65cxtaAug5L) | confirmed |
| `open-close` | [3aBwEHPn...eNPHkSnK](https://solscan.io/tx/3aBwEHPnHA7edGN7M6w3Tv3qRvQWq7dupKwm1tURz5Ue1uQpFjyuaveTsrvQJHJt9feraovVanZZHMA1eNPHkSnK) | confirmed |
| `close-create` | [47fCxbTd...6WdLHTGH](https://solscan.io/tx/47fCxbTdWn4PSL8JYbbNW8MpW8LCP8FdcoNqaaHVQwUuSfgzehwdEdtQbETyvwdHNooZUX3mk2m99ZYM6WdLHTGH) | confirmed |
| `close-approve` | [5nMC9Grq...L6rtyuVF](https://solscan.io/tx/5nMC9GrqpFxX4G7FKxWQp8sEQh1bDmbEvpXgNpNnLphmcb41K46XJBG4jJciWRHsy1KiWMVUfs1ZSsUAL6rtyuVF) | confirmed |
| `close-execute` | [31QMaNN5...hKcLix2a](https://solscan.io/tx/31QMaNN5g7d2zSbBqN3ZYZ1CqcBs1xSDdUtTQCC1CW5Y483t8CjbWyvNRoz6hSCD4VSPKgnczZSGb8YxhKcLix2a) | confirmed |
| `close-close` | [614nypwa...yEf8D27z](https://solscan.io/tx/614nypwaY6wGGfvX6HoNejVaJ19r9NJNQNnLew8Tcp6zR1WyYYHXf8knvGEDzsmUWmGn8r72pcABNGevyEf8D27z) | confirmed |
| `withdraw-create` | [5HifoUuD...a3NrEzNF](https://solscan.io/tx/5HifoUuDX3D9B5eQFbWJrfdsaPh7G1YHMcPTx5KSHFbwPFtqtAV4fAtpu7UE3wUKCSMzARsWNsf6vsG4a3NrEzNF) | confirmed |
| `withdraw-approve` | [2LReq3f6...RN3t33pP](https://solscan.io/tx/2LReq3f6wEEqhsnACvqWgib9j8AcenF2J5Eoe7cbavMvqHShVCJSkJL34xvuAvLowqZidb1PN7ALUef6RN3t33pP) | confirmed |
| `withdraw-execute` | [TRjB5Y2f...uovMBwuy](https://solscan.io/tx/TRjB5Y2f9qT234dLtN4DTNhEcG8Mqd4B9KEaLQeGg5o4gxmWKwJsotBrf7u2sbAquwGTrnGqsJQhFRnuovMBwuy) | confirmed |
| `withdraw-close` | [33tGG157...ciQCD2dG](https://solscan.io/tx/33tGG157JYPAD2S8DPUfuohp9iszGvazrFsnstuEx2FU3sVUmVjHYoBW2cxKbkVSuUA9vXt93juk3qEpciQCD2dG) | confirmed |
| `create-rig-wsol` | [3GrypyTG...sAbKJuLY](https://solscan.io/tx/3GrypyTGZ1dTuzaVj6LPFqWcBpqZPjTZGvr3wS1xjXGfGzMDtapbmm9oyRBzQ7GBDanDrfeKPFXEL3xEsAbKJuLY) | confirmed |
| `sweep-create` | [3VgARQL6...sHZ5Noqm](https://solscan.io/tx/3VgARQL6qy98dcxvC9hwrsqShxdES6ch9c6TDmHbV3n2fmgzt8W2iSnc9YQ2s6WkmD5M8gaJBB9ioKdPsHZ5Noqm) | confirmed |
| `sweep-approve` | [2VXMDNJR...mZKscQc4](https://solscan.io/tx/2VXMDNJRQcUKBdpfb51B6EVCYfZ8Z254m4eeu3iNsZVTjPPwQqSvoNggpQUoXSfWE6hp9sMZSBNp2AtNmZKscQc4) | confirmed |
| `sweep-execute` | [4DNoR7Ax...MDTGw6jn](https://solscan.io/tx/4DNoR7Ax14vENo5QWBpuXPE9M7Xa8cbSWb1SLPRyLmrkBvtkHj5nzJ7XcfFucmXEE851M1FzMMTmVhbvMDTGw6jn) | confirmed |
| `sweep-close` | [2oLP6wzE...77ZhzYWj](https://solscan.io/tx/2oLP6wzEmU1WyHwL5S6WY6rPtF7ShpdrGhqzMnue2ZM6sNVsFByTiw3sJJDXUmJeeSDXRZ1RSukQxJ2B77ZhzYWj) | confirmed |
| `unwrap-rig-wsol` | [VBtq7Ta4...geXu7rwu](https://solscan.io/tx/VBtq7Ta4tiyYd4NeBEfQ1xUmKzxcbdzZaRpyTz9g5Wn7JSgBSJv6ofwSLzU8BHhmGYMAQq8wjGj7pdegeXu7rwu) | confirmed |

</details>

### Percolator: a vault-owned portfolio opens and closes a short leg

[`proof/ven04.json`](proof/ven04.json), squadron R1. This run uses a direct bilateral trade against the project's own counterparty portfolio, because the Percolator market-maker close is refused (see Limits).

<details>
<summary>24 transactions</summary>

| Step | Transaction | Result |
|---|---|---|
| `executeTransactions/open` | [2UvGzbA4...WpwzGeuZ](https://solscan.io/tx/2UvGzbA4Q2B9nMeHcWYrpjKV45Y2Ly4RWNQMqb3kaGf5QQMELxw1LQe4mqMnw2i8K9g4hMhT7mkDeUPFWpwzGeuZ) | confirmed |
| `executeTransactions/close` | [gPucVNUm...pNPZ12BZ](https://solscan.io/tx/gPucVNUmeYvuuoD4uyUVRyUGTvEaQLpLBj3JbVdbNdYgPucmdMSoE1AzBhhTfHTWvPC8cmEbPtNfQWxpNPZ12BZ) | confirmed |
| `executeTransactions/exit` | [4tV79p5Q...o5RLfEvH](https://solscan.io/tx/4tV79p5QVHHukVjPunWkaUP2ZqyJUXPchyR1W47kbe81hy9WmaYw6XzFEEykiB5MaCCgTwerdwggFqs3o5RLfEvH) | confirmed |
| `executeTransactions/sweep` | [5bdoXAJA...MKriofDQ](https://solscan.io/tx/5bdoXAJAeGXCw41qtENmMkqith5rAhDh4swLKMkkVppNnxynsDJyiRLTvXKtnsLkFXbXfGLbox2Wd3syMKriofDQ) | confirmed |
| `fund-vault` | [5r5Qwwpo...KmGzDSMr](https://solscan.io/tx/5r5Qwwpo17JSH9EyYsWU7M3RqnpcjDzooVCBRnNMQST4syW65mnd1WZu5ePPG5dhHYGPeeUzqPZoLxqGKmGzDSMr) | confirmed |
| `cp-setup` | [2LLrt8hP...cfBt7ZPd](https://solscan.io/tx/2LLrt8hPik1W4QxnGuiFsntTCEcJPJAB7y8K8U2m67GJByENfXvm2VFB84Ax6gCcVELBdKaWqdoodCbDcfBt7ZPd) | confirmed |
| `vt-open-create` | [2hsXff4U...jmgDQ4uN](https://solscan.io/tx/2hsXff4UvvybnDow5qySPp8jMzUQEw4woXVjrePNPfyuuT4oB7Jgp7zo82yvmV4aGGudxZV93PKiGmAFjmgDQ4uN) | confirmed |
| `vt-open-approve` | [517YSdxR...1H78URQ8](https://solscan.io/tx/517YSdxRvCuXiYDeZvkZAbf8AwuNCwiwEWZVHYWR9g2hoFiFtDAcCQwRi67YCtf8L9jBCMfcre1Pm5jm1H78URQ8) | confirmed |
| `vt-close-create` | [5pHusudp...hoxP9vci](https://solscan.io/tx/5pHusudpTX6oye9qKVU224zuzRgp1eRuircLAhoczZBWZ2mGgjjSReyTLPGmArrVs9QvtLWmHAcotBrehoxP9vci) | confirmed |
| `vt-close-approve` | [28PF1EA8...eCZcW7w1](https://solscan.io/tx/28PF1EA8bwEyXJBRkb9cBAErf4Us8fjstcAevwxPti2oBkjSj8Mi1sfBXKV82mDY9XARLFJGsrNrENm1eCZcW7w1) | confirmed |
| `cp-exit` | [31Pq52da...1jxifniB](https://solscan.io/tx/31Pq52daNKnAXQ3Rgg5jqoTF1HFkovdaLNBAYeAsbb2fWdkHhdKkmzVqh4Y7znqaFF4ggWgCiPW9MtHK1jxifniB) | confirmed |
| `e0-pre-exit-refresh` | [5GkqrKT3...Ccq3otnY](https://solscan.io/tx/5GkqrKT3YGcuYdk9r1kfgA4hJAHFo7JzyaCLjPdH7nuSWJiyEdME8XmKGc77VrsxGVaPe96qLfg8xBpNCcq3otnY) | confirmed |
| `vt-settle-create` | [4rFq2hZV...x6rtnBJf](https://solscan.io/tx/4rFq2hZVaUY9DJsCcygZHVeSE34BDn6PtHEm4eQT6yBan1n9QHNdTQ7WGXPFrsLAZv19g3eSUHaVDcZdx6rtnBJf) | confirmed |
| `vt-settle-approve` | [4sC7umdG...5axup3Gh](https://solscan.io/tx/4sC7umdGvFkfNZjEsrGan5Rf1EyKV9LQZJ4oq9NoG8BM5k3PesWQTZcJwR2Cp78B47un2dSvHKpqSu8K5axup3Gh) | confirmed |
| `vt-settle-execute` | [kUXr5F3C...JaheRh7w](https://solscan.io/tx/kUXr5F3Ct58R3Ws9WT3oZHW3fYZfMf3gMLGEreJAum2FhjTp8xnR7yJwB7Pvv4ASH2ciTe5LKCaVxK9JaheRh7w) | confirmed |
| `e0-realize-pnl-crank` | [65KfY7iK...mEJmaPmv](https://solscan.io/tx/65KfY7iKUGABhKH8Kx6svNPXw9K15H2MPRixNTpvuw3xvmJMX9PoLaJn3kUXfX2EmRZ9sMxAzPcGc2t5mEJmaPmv) | confirmed |
| `vt-exit-create` | [4CtbPy7i...SWEBvCfX](https://solscan.io/tx/4CtbPy7iVrUAgqC5QEy8LUwLpT27NGxAi2PzLGcgHYQRSTbqBKwn3pa1T5ApwRMEYYh8b3diS2VaAa66SWEBvCfX) | confirmed |
| `vt-exit-approve` | [3kn4LLud...DkcToGGM](https://solscan.io/tx/3kn4LLudRNKnBbGvNjrkBvdZivmTcJqyvvyLuoRNQSHffXzCTyfRnuY5WV6TXvpu9rwEn36kNZJ2vyrWDkcToGGM) | confirmed |
| `close-squads-open` | [4vUx4ovZ...wg9Si4uT](https://solscan.io/tx/4vUx4ovZg5wmVAizKiM9X5faebDM6HHdxyicygEZQLZri3Y9cHXn7exkro7E4HgSr6JY6WzGRuGaBES3wg9Si4uT) | confirmed |
| `close-squads-close` | [A4wDo4gG...YSrewnRf](https://solscan.io/tx/A4wDo4gGSmXfuNk7ypbChYuRNopYnx73SMLMiBgBqgZ8rigKKGDTQtqKgMqqAhUX1cVmstNUhWe5o3mYSrewnRf) | confirmed |
| `close-squads-settle` | [xwJLFiFD...k7xLYuUv](https://solscan.io/tx/xwJLFiFDBUfubsTyL771igMn9gg2fyvoCjRDPQg8ECYyYuVFDJ8toFw7wuLtd7aUfAaHATJB9cejGFBk7xLYuUv) | confirmed |
| `close-squads-exit` | [5rcuhqhm...SpQf12z1](https://solscan.io/tx/5rcuhqhmRzA2TtitpwsGHpeJZqnXWz56kmdtzkq6HbFJaF6BmCdcGLG15i4FXPrYGmWtZK1GGrHK21BySpQf12z1) | confirmed |
| `vt-sweep-create` | [46PXiEDH...ZruQBwMk](https://solscan.io/tx/46PXiEDHJHSganHaifwZmqogUUxxDs9DBxu95Yx94NMLBtywP8M1qDT69FydD9jwS6cq8KH35njrnzANZruQBwMk) | confirmed |
| `vt-sweep-approve` | [3pgkNgtr...DRatkFRY](https://solscan.io/tx/3pgkNgtr7TkipJTqfttitmda9u9LvYcjLEnYApAJxuZ4BcgDi11eoUc8wksf4fu73DnYjeaAeT4gimC9DRatkFRY) | confirmed |

</details>

### Gate runs

Each venue and each safety rule the client relies on has a gate run: a tool that proves it on mainnet with small amounts and writes the result to a file. Code that depends on a gate reads its file.

<details>
<summary>Jupiter Perps gate: a 1-of-1 vault opens, closes, and gets a refund for an unfillable request (<code>proof/gates/j1.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `create-rj` | [3Av3R35w...wdJDCdkV](https://solscan.io/tx/3Av3R35whuBV8LFWfVuFUgrYgMSCtBVJnytaybjQnUec9yvrecC8t31kqCeqYdoWdS8LjyimrRMWJbaJwdJDCdkV) | confirmed |
| `fund-rj` | [4vhieRX5...ZbfEaPWg](https://solscan.io/tx/4vhieRX5kAZLwp23kjXf8YmPXZwCY1T3A6DL8oCgHzndM9P2cH6kacobyeg2pNNtJDTatj4EBsuZBNzZZbfEaPWg) | confirmed |
| `unfillable-prepare` | [23Ls2Roh...3pBKCvbG](https://solscan.io/tx/23Ls2RohNdWfR7AzvX1f5vPL1FuMjXZktQS5M4us8QKH3vHxWgazHjhn64KBDMVnqrzdEEZ7iLxa3x793pBKCvbG) | confirmed |
| `unfillable-execute` | [4YFMtNPM...xxMduhnQ](https://solscan.io/tx/4YFMtNPMi3YCYWLf5EfxEVZcbFfDEtpzJbmvpnh6eNZFfBRs2TdzQgM7TaA3uoNR1ofcQARK19YT5YGJxxMduhnQ) | confirmed |
| `open-prepare` | [36Un42YS...RkW6WKyQ](https://solscan.io/tx/36Un42YSwMB45A7L2rN7hX7rAWtwQbVAqXtJoVGwtZbmSR1NgCLPqt1fipYCBXfaTxeVXpLbMdyb7JtWRkW6WKyQ) | confirmed |
| `open-execute` | [2kvvj5J8...9kDwyAe4](https://solscan.io/tx/2kvvj5J8mXX2HRMgywM4XmzRdfkWRGo7rfHMd2SphpyVUCw59usuFX47MBMoX4CpVxa7Nf4QTUJiBwZN9kDwyAe4) | confirmed |
| `close-prepare` | [2cDv2Y7C...KhCiqv8E](https://solscan.io/tx/2cDv2Y7CQNxmRTKzzvt5VAVBX6hWyLr3uSpFCGFxjXdGfiptaWQ6cVYKEanYx1UVZBghJaPmoxzMTbFHKhCiqv8E) | confirmed |
| `close-execute` | [uty1q3Jb...C5LBB1oC](https://solscan.io/tx/uty1q3JbJTtBnsf8HR1aAdgznnK4gdQWBoZ5qy7oYgXTCKUfA9sdGdsn54HvvNcnCKTBHXEaP5YtMfhC5LBB1oC) | confirmed |
| `sweep-prepare` | [375egb21...4S6xLE59](https://solscan.io/tx/375egb21dJFK1B1ze7s4uPLrNCbZqPz1ABKtFrSrZgyuNBcBPipiju59Amu9DSunKfh3ZVL7Y4UsQywG4S6xLE59) | confirmed |
| `sweep-execute` | [27A6ayV7...b3JszdDJ](https://solscan.io/tx/27A6ayV7r7wGfAaSyL3LSRGyTGoxrX9EtGZ6BfYh67JVuz3LtbwBVBH9CNLrDC7gj3xqmWX6Xn59pPTnb3JszdDJ) | confirmed |
| `reclaim-unfillable` | [4831vU2C...82PR1cAK](https://solscan.io/tx/4831vU2CPJeYo8sRrNKrv3Sgcozuc4gN5tsJczGUmdGQYKZUwVSBzeHKYbFYUNtn4XE6LSK1bq58FMhh82PR1cAK) | confirmed |
| `reclaim-open` | [4StTsGQ8...P4jQiQ9f](https://solscan.io/tx/4StTsGQ8NwgULP1FCugwX5uFD3JoD6jmCHnUjp6Nb66N76TGZWth6Aiiamxj1ChRi4tp4rmQn4qpb9dVP4jQiQ9f) | confirmed |
| `reclaim-close` | [57i3L9hz...GEwopP6M](https://solscan.io/tx/57i3L9hzi5iCbekWPqxqGbi6J5gbdgcyJTruZkuyjzUNuZFteFbTFaw737Nth5KxJESfMyPPynnD7wQ2GEwopP6M) | confirmed |
| `reclaim-sweep` | [w1mQ7iY1...joz1PJh3](https://solscan.io/tx/w1mQ7iY19yc4dd2Ct5AQU6NJdEy1or7Mx493uq4wdsmAXgMcTwP4rawzySs6E9LVLsC1zTT6RZMw8sFjoz1PJh3) | confirmed |
| `requests/unfillable/keeperTransactions/0` | [65higD55...NGKPg53G](https://solscan.io/tx/65higD55YvHpJwzoVJyMxxUKz7PNkfAK6HofSPPothkRc6xEMLdjWpHASiEUW2PAVGzcd8hrshR89sJZNGKPg53G) | confirmed |
| `requests/open/keeperTransactions/0` | [3KUuZjFL...nHcZoxD3](https://solscan.io/tx/3KUuZjFLEoL2FjBBkvKFu4Y4BFveqNWK8F6RRhDKXARQ5t8b88gdhaYyF34WHjPuTsJbXZ5dRLm1CfLrnHcZoxD3) | confirmed |
| `requests/close/keeperTransactions/0` | [4B8f1sD2...RpJow4Dn](https://solscan.io/tx/4B8f1sD2DCY2PoT6YCHo6emVQkshNdpVuSQrnZkXJVpPFbvEBsys3ANFrx69Q8XhEoX6CSsn3HFhiB77RpJow4Dn) | confirmed |

</details>

<details>
<summary>Agent key gate: the Squads program refuses an Initiate-only key's approve, reject, cancel and execute (<code>proof/gates/ag1.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `create-initial` | [57xs1LDF...JKV7KX5w](https://solscan.io/tx/57xs1LDFvktBGTA5SpRamcRh5CckxfeBSuDqWKqJevRwN8rVcWDgtjiwxiDNTfsRktGDvzmbLBbQ1kFkJKV7KX5w) | confirmed |
| `refuse-approve` | [Z4XW5p4T...Dh7RTqDy](https://solscan.io/tx/Z4XW5p4TrLE5iRYqkHYFnsiUvGBSX8f4rPrcZXwXXQMAoh7CEFEQ4PPo7LLS1wuAJ9KKaWwQH7pP6txDh7RTqDy) | failed on chain with the expected error |
| `refuse-reject` | [2syBSmNd...JfDYh8LA](https://solscan.io/tx/2syBSmNdDuajbM78AhzAMtv5tNqdm3XijvwBRtoge9MdxiyHUTKUWszzHXj8acxVkccikVHB53AW3u9HJfDYh8LA) | failed on chain with the expected error |
| `refuse-cancel` | [3SZb3Qyk...GzMiup7V](https://solscan.io/tx/3SZb3QykMDSXQUPnfgqZBfZck4Ew6GKmJ8qgnAgzq7Yeg7WSUgi564CAVVfmYyqQ2igvxSn3hgoot4wfGzMiup7V) | failed on chain with the expected error |
| `refuse-execute` | [3YVD4aWM...FjK4KQvD](https://solscan.io/tx/3YVD4aWMgsscxSAGbf9a9QJskJE7d8yyghyoPiuoHHoQJ3R6rfFNuH37dDthXfkASyTi5J9hVsdfFbjxFjK4KQvD) | failed on chain with the expected error |
| `race-b` | [5XduVM9p...shzE5ZeW](https://solscan.io/tx/5XduVM9pFLtCs5fhRMi5Dv2FXt32qLxTXcmgZQQh7fQdNC4TkVx1Ydo5CjYWpTPBThLxrbBTGDFTZ8HZshzE5ZeW) | confirmed |
| `race-a` | [3LXTHeAF...di7GwK1X](https://solscan.io/tx/3LXTHeAFF7MbSSocy5vLvCyGgJAdS145V8441myEgXyGtmagxGp9h9KZwrzK3Y2pPuCKhvC6bJ2kuFuhdi7GwK1X) | failed on chain with the expected error |
| `race-retry` | [5cTZuNzJ...yWgsL2d1](https://solscan.io/tx/5cTZuNzJ5THETGADjENtnKoeRo5tDeM1XFyNPza2vi4wdC7h4UtgpMR4FvemsMFgkuchQexJnAu4UNJhyWgsL2d1) | confirmed |
| `cleanup-reject-close` | [2qWRkoPJ...pEakRy2c](https://solscan.io/tx/2qWRkoPJEHw21qDBc8ngffkJ93kj9FyECKUExCn4PbtPexC9382vrWCQfKDrgsGrWXc371YLPYdGrFPbpEakRy2c) | confirmed |
| `cleanup-sweep-prepare` | [64rYweBG...w5zDG5b8](https://solscan.io/tx/64rYweBGEDTesFVDEjvcpwh7Qw8dDTd5JqXxQgWH4aTgReS41AcsJwyfPBHCASMCpWW9iHWsZZA7LBSew5zDG5b8) | confirmed |
| `cleanup-sweep-execute` | [4juaMpY6...sNba7M8d](https://solscan.io/tx/4juaMpY6SZdQSPmBQb7SqioiR3U1bYjqzbKM6vbRSfgdrooPeuCS8ztcNLQ8RQa73BWeViVnUCUczrDDsNba7M8d) | confirmed |

</details>

<details>
<summary>Durable nonce gate: an approval that uses a durable nonce is flagged, then the nonce is closed (<code>proof/gates/n1.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `create-nonce` | [4TkAZ9ca...s9EaSPJ1](https://solscan.io/tx/4TkAZ9cab2RXSSyKPxjKXFM6DAzy6Nk6WcTEB35cjPXxgrikZC29ncKkh6bQapMmJ9cv4WSDjN4Mx8yqs9EaSPJ1) | confirmed |
| `create-proposal` | [5kqju3xT...VDBh3dJM](https://solscan.io/tx/5kqju3xTNJweesNW4qCBXG5iJwJoyQEPmEWtHPrDMxkVmUEYqvrWFRfwhRwnJxHvnnEU8s11QTfpkqBwVDBh3dJM) | confirmed |
| `approve-nonce` | [61FmA4nK...9Antmrtn](https://solscan.io/tx/61FmA4nKfTzYg4hX9CQkWsWQwyrK2xHRY3V2iBMd2iiPThS5Zk9Dqp9aWsrJGHyAvexzb9giBarHSXqq9Antmrtn) | confirmed |
| `cancel-proposal` | [4jwKtQ3Z...GEYp9dtP](https://solscan.io/tx/4jwKtQ3ZqcgHMn8HLs2FFAjntPdgxVzB5MWPfDq8gML7p48hyFoh3WLayBem2DXvwdHLpvGACMLdDXVXGEYp9dtP) | confirmed |
| `close-nonce` | [4Bv9q4kJ...o5HvGqaf](https://solscan.io/tx/4Bv9q4kJTtp1QDji7ivZhmBstRz6k8BaTXWxPKjA1YEremRntP4WK16hd45JqTPuALco3bXzBQmz38rqo5HvGqaf) | confirmed |

</details>

<details>
<summary>Simulation and time lock gate: simulation as the vault and of the real execute, before and after a time lock (<code>proof/gates/sim.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `enable-timelock` | [2QRVPzch...dwm3QH1A](https://solscan.io/tx/2QRVPzch2pv1TmUhrnSHYmij4fyJUa7A9J2N4rudYkmbAZAbBZrJRYUXxn5KRsTWTtJKuHydvFMUK5Azdwm3QH1A) | confirmed |
| `prepare-locked` | [32c6VMgn...L41HRmfx](https://solscan.io/tx/32c6VMgnwNUYD7AxLxQRutSZHKmYwmRRP6j9RJJU43x3fywxdAcz4TF6caXCDZyCZVD3xZfb4eF7H7rCL41HRmfx) | confirmed |
| `cancel-and-close-locked` | [3qWfYEb3...wTuvJhVV](https://solscan.io/tx/3qWfYEb3d7iwyTkWP72et1akjumpUxW6UcPGHbJrz9qqsxfRwiVPEfipW4S2vpFQ3413v4rtzQfbWgm8wTuvJhVV) | confirmed |
| `restore-timelock-prepare` | [4LzV2Ggt...a49YvGBi](https://solscan.io/tx/4LzV2Ggtu18FmmURY8qbWK5qe6DzMQRkvL9mZCf9Anjm5PpU3ogdVzpEPRUwzdeK9hNeg7NMGvULetxaa49YvGBi) | confirmed |
| `restore-timelock-execute` | [5FyBGDV3...og3xCbEY](https://solscan.io/tx/5FyBGDV3a9f1DGpXEoK4Gdjtbnuagnxy4WjpbcMatP7YL4fiWdFEPL149DYg1XTrPT2Dmt1YDNax388Zog3xCbEY) | confirmed |
| `restore-rent-collector` | [4mfW2292...mEgKaPcZ](https://solscan.io/tx/4mfW2292Tvg6gTMH1bLJpTTjiuEfwyjjsxCxai4E5v154TQSfFGR4aBZzYBPWiXwYU697JT3aUZAXVNvmEgKaPcZ) | confirmed |

</details>

<details>
<summary>Vault swap gate: direct and routed Jupiter aggregator swaps from a vault (<code>proof/gates/s1.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `routes/direct/execute` | [szbfiee5...msVfZZEx](https://solscan.io/tx/szbfiee5JyPnf6GoQ64zUmuPcAHWZkeTin62smq6HEQz2jVK3Afd8oWWMuPNUvJdMQ5qPSRXMSL2HpemsVfZZEx) | confirmed |
| `routes/routed/execute` | [5K6GPEoW...WJbE546D](https://solscan.io/tx/5K6GPEoW4doQ1zgaJt4UNfyYYHxKACLaheiQATCKeRhFKZcy7q2cduwe7mnPeN93drH5bcFp7A8sYzo3WJbE546D) | confirmed |
| `fund-direct` | [2JhRvxpv...78Qi7pfs](https://solscan.io/tx/2JhRvxpvjPXPYLMbsJjfneSzrjJRbaxDgmTcGzDgMfDyTLMG8PJkuYespy98xD16HfMwZEXUeD4itmyx78Qi7pfs) | confirmed |
| `direct-prepare` | [4mbESpyB...47i79nLY](https://solscan.io/tx/4mbESpyBs32ATXJEq4rcXxNvrSo86mbVbUg49vwcog3QjZGguUgxixmyYs4CRwAhtepEh3itTr5RhUvJ47i79nLY) | confirmed |
| `reclaim-direct` | [SCBPobGi...QEz6p57K](https://solscan.io/tx/SCBPobGiZQBWjv7NAqXZbsnZqHV34ko5BUjWCm6ANcAremmHuzkXCjwSW7tPRHU2sCYndBjskpL3aCrQEz6p57K) | confirmed |
| `sweep-after-direct-prepare` | [3gxmRWM4...G7KFdGd5](https://solscan.io/tx/3gxmRWM4TkC9wWYiEq8SCB9zPzJbDgV12zbUn7RVQF8JWz5KhjRKZN3oZ6Papc2Yaa85Pq6QQowHMcRGG7KFdGd5) | confirmed |
| `sweep-after-direct-execute` | [4wewySuM...fR6MAsYz](https://solscan.io/tx/4wewySuM9BsTpQYHiH4L3BfWv4KS7BnCfhx8fTPYEqRn5CmKos5cvWCcYmoCDzSBSrPn3KDEgCn9PvSRfR6MAsYz) | confirmed |
| `reclaim-sweep-after-direct` | [nejJYs6T...dVLHF66a](https://solscan.io/tx/nejJYs6TdjreMCRS3atutby7EdLhEvFymQUCBPtN9kQGgiVcZVSp48XpP4YASgDHTiVb41tqKCXt44LdVLHF66a) | confirmed |
| `rebalance-sol-to-usdc` | [5A9ASeyA...ZMxFrVYb](https://solscan.io/tx/5A9ASeyAAhr3ruNQGFzkEsK4CEQ43yHm5GiHsauJPqYknr3KxXGVZPErKYa8WE8NuYGr6ZngnVYysARYZMxFrVYb) | confirmed |
| `fund-routed` | [2STZHXM2...oTeDiNrs](https://solscan.io/tx/2STZHXM2PXuY72qiW3oFjATw94oDw941SbEb5Pd1WmB1FEgNxpYBFNTSuNrsbZv9asg1U8TZxQq28cCnoTeDiNrs) | confirmed |
| `routed-prepare` | [34v1vrmx...zFTiPeVu](https://solscan.io/tx/34v1vrmxtp7jf9aPbSwgunMuNb3myKHXcoKDa1wdXDL3NfYpqiLNQ4pbAeUKWGH5nvf4d2oWbYdVQgedzFTiPeVu) | confirmed |
| `reclaim-routed` | [3BQRZE34...E2dGwyxN](https://solscan.io/tx/3BQRZE345BCEFTkNFo4gdHk5wfeBxMF3pBdNUUQxkEPp833JkzXf6Ma31e9nJkaAVPwEubbUqNifaWsUE2dGwyxN) | confirmed |
| `final-sweep-prepare` | [5EgCge7s...3CWVW3W6](https://solscan.io/tx/5EgCge7s56dYxu5rjHZ8DPED3FQ7NdH36YnrDZCJ2yuE3Aa8EcmY4EW8k3whS4k5onGxbeuGxGnj7NJ43CWVW3W6) | confirmed |
| `final-sweep-execute` | [24wKzD2q...ho7uNNwN](https://solscan.io/tx/24wKzD2q9UAZvqUSLnVKVmfwwAu1KiavmrK1N6iJ9fRjspBXEpoYbQsavWdapgHkR5jAPimLvovePU3Aho7uNNwN) | confirmed |
| `reclaim-final-sweep` | [5tEeF6EN...9AhvqRGw](https://solscan.io/tx/5tEeF6ENE93FcHw4YeMD1xGc8QY9p4qZQUT78GyD4KjYbBcU1CZqi6eTgp95quTz7CwmVUiYNYqLrKas9AhvqRGw) | confirmed |
| `final-rebalance-sol-to-usdc` | [3QAitPef...51mdSsZN](https://solscan.io/tx/3QAitPefUXZNCM19fGXyvQKeVbAKukSjiX8XMVcGHTDPM6i9YYdajcbv5bc6eMYgF5wKxGoMBohvtWRY51mdSsZN) | confirmed |

</details>

<details>
<summary>Phoenix gates: a vault PDA registered as trader, then deposit, trade and withdraw (<code>proof/gates/x1a.json</code>, <code>proof/gates/x1b.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `registration` | [2D6F7Jc6...WdKJ1jQM](https://solscan.io/tx/2D6F7Jc6STZMkok6sqbQ6FHd64HLWzbsQKauvNKdTBS781XNetaeMBEvpmUk9GR5Kq2JW9mpTP79Y7NmWdKJ1jQM) | confirmed |

| Step | Transaction | Result |
|---|---|---|
| `fourExecuteSignatures/0` | [5nM4PSeT...f9pYLE57](https://solscan.io/tx/5nM4PSeTX8ecjteiNuzi7Qv5pG7mjgzCCSUPgteKdaSjfjx4M7WGBZbbePcFScPesG7QhG3L5HGY2ygCf9pYLE57) | confirmed |
| `fourExecuteSignatures/1` | [2MfqfbMc...aXJ619kt](https://solscan.io/tx/2MfqfbMcDRAjiNcmYkcSWZohK6XUzjo3LTuDdebzVtTGQchFaS5ZJoUNZ3NLCHqndct1HDAivaU8favtaXJ619kt) | confirmed |
| `fourExecuteSignatures/2` | [ADSaXfo6...HLm5WhBV](https://solscan.io/tx/ADSaXfo6EKnA3cUt29dUFrsDjzGBM11tW3myuzfxY1UsxqyoPUedUFLc4vhJcnQJcdF4NQh6Yz2ytNkHLm5WhBV) | confirmed |
| `fourExecuteSignatures/3` | [3a8dURE5...wecgeFjs](https://solscan.io/tx/3a8dURE5sUuiHX1v7PJ7mJkaskSpq3A33KRp5LfQwu8ybE9zKodQ7JjqDBzVS5Wpd1FrAAA5wTFbd81uwecgeFjs) | confirmed |
| `fund` | [3WATmLRu...G5ZUs7mv](https://solscan.io/tx/3WATmLRuJhZK12dZbgn4XxCrF9XejDnMupcK7CRY4KQRWy8LmsmdcGVPdHRPuxcpXbQwBsiM8zj7aFq2G5ZUs7mv) | confirmed |
| `vaultTransactions/deposit/prepare` | [5WgC3Kiv...P3PJVsFd](https://solscan.io/tx/5WgC3Kivkah3MrsGbk2P67udbRtc5zdnPJVXcxgG78zyepXFp9ccSN48kXAmhLWc84kqUbccJfjyVxucP3PJVsFd) | confirmed |
| `vaultTransactions/deposit/reclaim` | [3AqRWT6w...iK8GXR42](https://solscan.io/tx/3AqRWT6w2ZYWQnA6evbfqUx2UejgbcfL7taNoH1fNMYpQLiZ7XLygkqT7eaAzY5qBiZHwzNwvCSDdug2iK8GXR42) | confirmed |
| `vaultTransactions/open/prepare` | [3EJjSVvj...VnD8ssXs](https://solscan.io/tx/3EJjSVvjRBcfr3DrLnXi4Vk7fzB3WXD9kwXYAPMbgpvVT48dBUHWDyuRXkFAyANqr1uk5XcNiDmhKJpKVnD8ssXs) | confirmed |
| `vaultTransactions/open/reclaim` | [61K7yeD8...Dk2kVPRP](https://solscan.io/tx/61K7yeD8rAyypbLiEzxC2kpyDP154JJ4jYb421E17Hrq8viR6YFMzfBKTBCZx5wPkYuEPVWXinPmkefNDk2kVPRP) | confirmed |
| `vaultTransactions/close/prepare` | [4ZPeAPT7...D45GYGT2](https://solscan.io/tx/4ZPeAPT7mrEC6mUuKgiUjqr2bAnF9axiGSQH3KGkb1vkGgUNREPgfWdg5t4xVTdKZY6bXys9qpDARiG7D45GYGT2) | confirmed |
| `vaultTransactions/close/reclaim` | [5DeobzBJ...ws2XKDRJ](https://solscan.io/tx/5DeobzBJEjBK7Sq9hiX2TG1QuGbp591wZaQZSKhFMEP4rxtxbxSQfGG4tPphCwW7ujtf6PFaCsCbmVv8ws2XKDRJ) | confirmed |
| `vaultTransactions/withdraw/prepare` | [5fhnouMr...V3x3bEkm](https://solscan.io/tx/5fhnouMrWBiFHjcKWJLq9WKokDdyAdDykGhko1zeLpvVf4k7VphJALv7XQVS2A5KkxXZCmJ6jZNoJ1WVV3x3bEkm) | confirmed |
| `vaultTransactions/withdraw/reclaim` | [3MZvrguk...PvEb65hZ](https://solscan.io/tx/3MZvrgukbvphnErcbKCkMVyc8Lisck6kqN1k48mB73wFBqCCofTu6ZffS9EDNJS29RNMj4LDRg31noVuPvEb65hZ) | confirmed |
| `vaultTransactions/sweep/prepare` | [ECv9WLW4...7D52s9Vj](https://solscan.io/tx/ECv9WLW42hW1stQgVvtwkVEKKYjJa8s4vwGBRUuBSWkrLVg8BSsrPxPXp9iqGdeWR6o3cxkXvsxWL8m7D52s9Vj) | confirmed |
| `vaultTransactions/sweep/execute` | [2TFHF9KW...nzZqFKW2](https://solscan.io/tx/2TFHF9KW5hkivHAdaokyrZZhN5uni3yy5K5YG52zR6U4GVkZjVvTRTowXEeqVDT4Q2B63pn71dWtHa2onzZqFKW2) | confirmed |
| `vaultTransactions/sweep/reclaim` | [5GSQbpJ6...ePxafesY](https://solscan.io/tx/5GSQbpJ6yibGhHg81mZ8BDF4FWQBoJSuysFzARdj4g6sC9tGvUfn7t5cmpm3N5XQ1MuAygiFfyZrhXBHePxafesY) | confirmed |

</details>

<details>
<summary>Percolator gate: vault-owned portfolio, bilateral path (<code>proof/gates/p1.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `executeTransactions/open` | [3RENAuFW...EJpqroNA](https://solscan.io/tx/3RENAuFWbzq1QSETWoN1juquTc3kNW2Xvb5Z8o6sKvgxbk6P6Ptcd2WBLa3wSrtLYvXwuh44mKaqMuQLEJpqroNA) | confirmed |
| `executeTransactions/close` | [5xhaRm5F...gsDWv7f4](https://solscan.io/tx/5xhaRm5FrBom7TbmAT9jx6PB9EKZcFAbXswpiK5d1MqZrCZCEqRfz8vcUeA66ycepBwQ78t9obSsrod8gsDWv7f4) | confirmed |
| `executeTransactions/exit` | [4d18AnsA...Hm6vp6Rb](https://solscan.io/tx/4d18AnsAS8WrZuGKcJhkLMESgcGnpeh7Vjgm2axCUCswhu2RnYBkXr69jSCMudzVV9p9RB3Asmwg6dfVHm6vp6Rb) | confirmed |
| `executeTransactions/sweep` | [anASpx7u...nkpKVVku](https://solscan.io/tx/anASpx7uX6m9ndknuxzvVoSaYKPExrBzdgYjSQWNqbkvgN1CubKuhxZjai3jfMNoSDpBRxVXTP4ViF9nkpKVVku) | confirmed |
| `transactions/0 (fund-vault)` | [7B39zEMQ...NoSq2ioC](https://solscan.io/tx/7B39zEMQh3R33petUn1jgbg2noPL9DcyUE8X2J5iLMgdwAscj6gEHpscgMvQr594aLNRUxXzYBXSFctNoSq2ioC) | confirmed |
| `transactions/1 (cp-setup)` | [5uURuu5C...MP79fZbj](https://solscan.io/tx/5uURuu5CWdXPaMtSWE9iQo4q7c2ceXvJVkdAN68Ub6GVsvVq994hksYB8mZhHJaBCJCtfcm2sjUH9KdvMP79fZbj) | confirmed |
| `transactions/2 (vt-open-create)` | [3kRKCkCk...NmhLncwc](https://solscan.io/tx/3kRKCkCkQ1kiuAEh7TQXELptdq8jjdX4GQGLFMS6oKUR3eLJqmAT1HkPE4XfKvkWdDrVs7p34PmeUZV1NmhLncwc) | confirmed |
| `transactions/4 (vt-close-create)` | [pMLe2eiV...ZHQnN5ur](https://solscan.io/tx/pMLe2eiVP586pvJtB4MzisiHmCiKp9aBHZgzBYHqfyLu8ENrAqq22goWYKqfSSqbwPsCgT42hALmziJZHQnN5ur) | confirmed |
| `transactions/6 (cp-exit)` | [5ZeuY3aa...Ce8789ZH](https://solscan.io/tx/5ZeuY3aa2cZFQ4XXqbuqcTeWKkAnSaJsNhoY6we4qDnXBbTQSWS2v78gXVrRxQCuVn8UFy7k2SB4UEARCe8789ZH) | confirmed |
| `transactions/7 (vt-exit-create)` | [3AN8CAga...E3KCBx4d](https://solscan.io/tx/3AN8CAgaDrh47rymZT1K97EBFqsztg53B1ErdHbBgPExswpMJmnHMpHxzWHkc2ohztUfDE6Ht13Up5LdE3KCBx4d) | confirmed |
| `transactions/9 (close-squads-accounts)` | [4tZLaJco...9qzjXhGK](https://solscan.io/tx/4tZLaJco18tV1uTadouCKDMVRXVfXaqPiovP1U4aXSysT3GrrtV3yTq3P4J8fDg1pF8nACH9gXrCcWfC9qzjXhGK) | confirmed |
| `transactions/10 (vt-sweep-create)` | [5LEkn7C2...uhxok4Cg](https://solscan.io/tx/5LEkn7C2EqV2sL1kHrGVng89uZhvMGufYrkcJTv761NWFh9LisHrwDxbHTnNDKJPQxAPc7eosBKwjnMkuhxok4Cg) | confirmed |

</details>

<details>
<summary>Rig setup: squadron creation and funding (<code>proof/rig.json</code>, <code>proof/rig-longtail.json</code>)</summary>

| Step | Transaction | Result |
|---|---|---|
| `squadrons/0/creation` | [24FhfeYD...rc7ziMrZ](https://solscan.io/tx/24FhfeYD5j6o2oJ7LbXYHtNAbU6Vj9ZW2aB6FoqSDaVvdUaCp4axHXNkfs68EmnunxhQXERwecDaicCCrc7ziMrZ) | confirmed |
| `squadrons/1/creation` | [4FzKwkqN...QyJEKRJA](https://solscan.io/tx/4FzKwkqNgPSFoN4TEEn4cby1bQppketqnp73SVf9S4XdvLcSF4Soo9MZYMabBpExacAVUgNoUubSgrPCQyJEKRJA) | confirmed |
| `squadrons/2/creation` | [3XxKf1AA...8iWS4wRJ](https://solscan.io/tx/3XxKf1AAwUWyKftk5bnkMeqqkVEuuTtto7mrJLawJcJXSfRHqoyvVjqLqjrqwcVSAhb7SVHGV9bkFLR48iWS4wRJ) | confirmed |
| `transactions/3 (token-R1)` | [5iihoBq2...y4FaqzXc](https://solscan.io/tx/5iihoBq2ycJ8hjvNpCHMrWB8VfDMVmudVQxC9dqVqyQVxK5iRmrnPz66hz6xzzRYrgEah883ZMZWi7tgy4FaqzXc) | confirmed |
| `transactions/4 (token-R2)` | [4minWvmX...yg14BYKR](https://solscan.io/tx/4minWvmXbnAsidt2i7qEXZ9Gmk1w7ryJZvQJPGEZho19kyGwAcmVZj2as6VJgScGiRpdTSme1H9sVu7hyg14BYKR) | confirmed |
| `transactions/5 (token-rehearsal)` | [2rUAHaLV...r6htdSTK](https://solscan.io/tx/2rUAHaLVEGW7SafRa3ZvA2rmpNtrvRu7Eg9vJ3Szub7jgEFYouFAxPj4CWCLshv8muScHGBvJAWdYpd4r6htdSTK) | confirmed |
| `transactions/6 (fund-rehearsal-sol)` | [M3C7yjqf...vboaLVZK](https://solscan.io/tx/M3C7yjqfu4jVr4dhm6bAvMXPXLxR7DoegdqXTyzLugFg1BczzYGxJrwX7jyee81US7u6HCBx1toe8mrvboaLVZK) | confirmed |
| `transactions/7 (fund-voter-1)` | [5WH7dkcd...RPk6CGaA](https://solscan.io/tx/5WH7dkcdUXRYCAgou3nGDSkmj3j4UAB2uookwZo9ETcFX864AGpcjJvGFFKmcBZxXFKPK7hTwhfezh38RPk6CGaA) | confirmed |
| `transactions/8 (fund-voter-2)` | [3xDxfdDi...w62iRaUN](https://solscan.io/tx/3xDxfdDixP79JniR5dU1ankQrKxXd3TS42g4kpDDWvfKKgdEMtbqMGp7epUGTBhWWMXChpHXa8h8ghi4w62iRaUN) | confirmed |
| `transactions/9 (fund-test-agent)` | [3JY3KFhw...qQwdUvac](https://solscan.io/tx/3JY3KFhwhuzbEAcdGqv5eiArKAcdLvyZSmY7PQHtwGixBYTArHRomY1K65gZHmVvWN4bAkwbF7bgDcRyqQwdUvac) | confirmed |
| `transactions/10 (fund-rehearsal-usdc)` | [3egssn4n...ZpQDxgzc](https://solscan.io/tx/3egssn4nWQM5vRmDxTTFVnXprPpgHmdyf8j9HNdybA4CK1GJJRFEwMKuA4HFsMsLmGkN1bRezcpwbg4fZpQDxgzc) | confirmed |

| Step | Transaction | Result |
|---|---|---|
| `purchase` | [2VgRGMWY...Ye7XSLqo](https://solscan.io/tx/2VgRGMWYpvJxUBG8yWiQLfQqJ2rrm8ACWMtbNAKrCnvKTBYc9MKeTbC4uuiqcBTdktD94SGPAoP1Xzw6Ye7XSLqo) | confirmed |
| `transfer` | [2UbMrNxi...7tigvNJY](https://solscan.io/tx/2UbMrNxiTxRnwwb4ZKLtg49U45RaDqW67UJzGmQQ6mdZbxnGJ34Lv5iCcu5EwoKfustvgcAvVeGVq3pq7tigvNJY) | confirmed |

</details>

## Why Solana

- **The multisig is on-chain state.** A Squads v4 multisig keeps its proposals, approvals and time lock in program accounts, so members coordinate through the chain with nothing but an RPC endpoint. The web app works with no server at all.
- **The program enforces permissions.** An Initiate-only key can propose and nothing else; the refusal is the Squads program's, not ours (`proof/gates/ag1.json`).
- **The vault trades by CPI.** `vault_transaction_execute` lets the vault PDA call Jupiter Perps, Phoenix and Percolator directly, so the position's owner is the vault, not a member's wallet. The runs above show it on all three venues.
- **Cheap enough for many signers.** A proposal's create, approval and execute are three transactions at a base fee of 5,000 lamports per signature, so a team can put every treasury action through its members.
- **Keys on phones.** A member key can live in the Seeker's Seed Vault and sign through Mobile Wallet Adapter.

## Run it locally

Use Git, Node 24 (see [`.nvmrc`](.nvmrc)) and npm. Work from the repository root.

```sh
git clone https://github.com/chaintail/opensquadron.git
cd opensquadron
npm ci
npm -w @opensquadron/web run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open the [example squadron](http://127.0.0.1:5173/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a). Try **Proposals** and open a request to inspect its vault, instructions and votes. This development build uses recorded data for the example. You can explore without connecting a wallet, running the API or moving funds.

### Run the optional API

The server reads exported environment variables. It requires a port and the expected browser origin for sign-in. From another terminal in the repository root, start a local health check with a disposable database and no external RPC.

```sh
HOST=127.0.0.1 PORT=4321 SIWS_ORIGIN=http://127.0.0.1:5173 \
  DATABASE_PATH=:memory: RPC_URL=http://127.0.0.1:4322 \
  npm -w @opensquadron/server start
```

In a separate terminal, run `curl --fail --silent http://127.0.0.1:4321/v1/health`. A successful response includes a list of providers. The loopback RPC address in the example intentionally has no data source. Stop both services with Ctrl+C. Settings in the in-memory database disappear when the API stops.

### Use live data

Run `npm -w @opensquadron/web run build` to generate `apps/web/dist`. Serve it with a fallback to `index.html` for application routes. The static build omits the recorded development provider. A standalone build starts with the public RPC for the selected network. Configure a second independent provider in Settings for verified reads and signing. The hosted mainnet configuration uses a server proxy and a public secondary by default.

See [`.env.example`](.env.example) for a short list of settings and the [server configuration example](apps/server/ops/server.env.example) for the deployment options. The server requires its own environment. A file copied into the repository root will not set those values for the start command. Only public settings belong in web builds.

| Setting | Purpose |
|---|---|
| `VITE_SERVER_URL` | Public API origin used when building the web app. Leave empty for a standalone build. |
| `ANDROID_CERT_SHA256` | Optional signing certificate fingerprints for Android app links. |
| `PORT`, `HOST`, `SIWS_ORIGIN` | Server port, listen address and exact browser origin. Sign-in and member services require matching deployment settings. |
| `DATABASE_PATH` | Location of the API's SQLite database. |
| `RPC_URL`, `READ_RPC_SECONDARY` | RPC settings for live server data. |
| `CMC_API_KEY` | Optional server-side CoinMarketCap data. Prices and pools work without it. |

Hosted agents require an operator-managed key store and an explicit squadron list. Telegram delivery requires a configured bot, an HTTPS origin, a webhook and a paired recipient. See the [operations guide](apps/server/ops) and [browser companion](apps/extension/README.md) for their separate setup steps.

### Verify the checkout

The browser tests use the Chromium version pinned by Playwright. The deployment configuration tests import `yaml` from Python 3. Install PyYAML through your operating system or in a virtual environment. On Debian the package is `python3-yaml`. Provision the browser and its system libraries while online. The first command below may require administrator access to install operating system packages.

```sh
npx --no-install playwright install --with-deps chromium
python3 -c "import yaml"
npm run verify -- --offline
```

The offline verifier uses the installed dependencies, repository history, fixtures, golden vectors and LiteSVM. It needs no funded wallet or market data credentials. The [fresh checkout rehearsal](tools/proof/readme-run) also builds the web app and walks through the first visit at two screen sizes with external networking disabled.

## Tests and gates

| Command | What it runs |
|---|---|
| `npm run typecheck` | TypeScript across every workspace. |
| `npm test` | Every workspace's `node --test` suite: decoders against golden vectors, the Squads lifecycle in LiteSVM, venue conformance, risk maths, the web screens' models. |
| `npm run verify -- --offline` | Verifier tests, workspace tests, typecheck, the repository guards (ownership, frozen files, package boundaries, text, secret scan), vector manifest hashes and case counts, and every JSON file under `proof/`. No network. |
| `npm run verify` | All of the above, then the annotated signatures under `proof/` re-checked against mainnet: finalized and matching their record (`--rpc <url>` to choose the endpoint). |
| `node packages/vectors/src/squads/generate.ts --check` | Regenerates the Squads golden vectors with `@sqds/multisig` and compares them. |
| `npm -w @opensquadron/web run e2e` | Playwright browser suite for connect and the sign flows, with an injected wallet. |

Further evidence in the repository:

- One decoder, three languages: TypeScript, Kotlin and Swift agree on all 783 cases with zero differences ([`proof/diff/ios.json`](proof/diff/ios.json), [`proof/diff/android.json`](proof/diff/android.json)).
- Security reviews of the signing path, each finding traced to a file and line, in [docs/security-review/](docs/security-review/).
- Adversarial maths and mutation tests of the risk package in [`tools/qa/cut1`](tools/qa/cut1).
- CI (`.github/workflows/fast.yml`) runs the guards and the typecheck and tests of every affected workspace on each pull request, on GitHub-hosted runners; the Android chain core and debug build have their own workflows. Release signing, deployment and the mainnet rehearsal need secrets and are not run from this repository.

## Built during the hackathon

The original hackathon work covered the shared TypeScript core, venue adapters, web interface, hosted APIs, mobile chain libraries and proof tools. The mainnet examples above describe specific runs from that period. Later changes to the interfaces, adapters and operational tooling have their own tests.

## Limits

- **Percolator close.** The Percolator market-maker close is refused, so the vault cannot close a Percolator position against the market maker. The Percolator runs above use a direct bilateral trade against the project's own counterparty. Percolator's Round 4 markets settled on 2026-12-07, so the hedge planner shows its row as "Markets closed"; the planner proposes on Jupiter Perps and Phoenix.
- **Agents.** The server requires `AGENT_KEY_SECRET`, a configured key store and an entry in `AGENT_SQUADRONS`. An unlisted squadron cannot enroll. Private history requires a member session. Keep agent permissions limited to proposing.
- **Mobile.** The Android and iPhone source trees include native screens and wallet integrations. A simulator or emulator result covers only the tested build and scenario. Device wallets, app distribution and push delivery need separate checks.
- **Wallets.** The two historical web mainnet runs used an injected Wallet Standard signer. They do not establish compatibility with every extension or mobile wallet.
- **Swaps and apps.** The available routes depend on the quote provider, eligible tokens and the current transaction. A site can request a proposal only for supported actions. It cannot use that approval to execute a vault transfer.
- **Local storage.** If this browser cannot save a newly created squadron, copy its address from the confirmation screen before leaving.
- **Hosted integrations.** Real message delivery, third-party assistant pairing and public RPC availability depend on deployment configuration and the external services.

## License

GNU Affero General Public License, version 3 only (AGPL-3.0-only); see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 Chaintail Labs Inc. and the OpenSquadron contributors.

- Squads v4 access uses [`@sqds/multisig`](https://www.npmjs.com/package/@sqds/multisig) 2.1.4 (MIT). The golden vectors are generated by that package and pin the byte-level behaviour of every other client.
- `packages/venue-percolator/vendor/` holds files from [percolator-cli](https://github.com/aeyakovenko/percolator-cli) (Apache-2.0); the revision and changes are in `NOTICE`.
- The test kit loads deployed Solana program binaries recorded from mainnet-beta. They are test inputs only; this repository's licence does not relicense them. The closed-source Jupiter Perpetuals binary is not included: its pin stays in the manifest, `npm -w @opensquadron/testkit run fetch-programs` fetches it, and the tests that need it skip until then. See `packages/testkit/NOTICE`.
- Runtime dependencies keep their own licences; `package-lock.json` records every version.
