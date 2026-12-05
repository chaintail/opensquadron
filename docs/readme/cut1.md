## Cut 1: a Squads multisig that owns its hedge

OpenSquadron is an open-source (Apache-2.0) treasury client for Squads Protocol v4 multisigs on Solana. It is for teams that hold a treasury in a Squads multisig and want to hedge it on a perpetuals venue without one person signing for everyone: the vault itself opens and closes the short, and every member approves each step on their own device after that device has decoded what the step does. Cut 1 is the part of the project entered in the Solana Perps and Prediction Markets hackathon.

### The loop the video shows

1. On the desktop web app, the Overview shows the vault's value and SOL share ([apps/web/src/features/overview](/apps/web/src/features/overview), [packages/risk/src/nav](/packages/risk/src/nav)).
2. The hedge planner takes a hedge ratio and sizes a SOL short: notional, collateral, leverage, liquidation price, carry, and exposure before and after ([apps/web/src/features/hedge](/apps/web/src/features/hedge), [packages/risk/src/hedge](/packages/risk/src/hedge)).
3. "Create proposal" writes one Squads vault transaction and proposal that opens the short from the vault on Jupiter Perps ([packages/venue-jupiter/src/write](/packages/venue-jupiter/src/write), [packages/squads/src/write](/packages/squads/src/write)).
4. The server's watcher sees the new proposal and sends a Telegram alert to the members ([apps/server/src/watcher](/apps/server/src/watcher), [apps/server/src/notify](/apps/server/src/notify)).
5. The second member opens the proposal on a phone. The client reads the multisig, proposal and transaction accounts from two independent RPC endpoints, compares the bytes, decodes the inner instructions itself and shows them in plain words with a "Simulated as vault" tag ([packages/solana/src/client.ts](/packages/solana/src/client.ts), [packages/decode/src](/packages/decode/src), [apps/web/src/features/proposals](/apps/web/src/features/proposals)).
6. The member holds to approve; the transaction is checked against what was shown before the wallet opens ([apps/web/src/features/sign](/apps/web/src/features/sign), [packages/txcheck](/packages/txcheck)).
7. After the time lock, a member executes. The real execute is simulated first and gates the button. A Jupiter keeper then fills the vault's request, and the settlement state moves from waiting to filled ([packages/venue-jupiter/src/write/settlement.ts](/packages/venue-jupiter/src/write/settlement.ts)).
8. Risk and Positions show the vault-owned short, the net SOL exposure after it, and a close action that goes through the same proposal and approval steps ([apps/web/src/features/risk](/apps/web/src/features/risk), [apps/web/src/features/positions](/apps/web/src/features/positions)).
9. The Proof page lists every signature with an explorer link ([apps/web/src/features/proof](/apps/web/src/features/proof)).

### Built during the hackathon

The repository starts with its first commit on 2026-12-04, and every commit since is dated on or after that day (`git log --reverse`). The modules below were written in that window; the parts taken from other projects are listed under "Reused open-source parts".

**Shared core**

- Contracts: shared types, JSON Schema, OpenAPI and fixtures that every package and app builds against ([packages/contracts](/packages/contracts)).
- Solana RPC client: batching, retry, failover, balances, lookup tables, simulation, send and confirm, and `readVerified`, which reads the same accounts from two endpoints and compares them byte for byte ([packages/solana](/packages/solana)).
- Squads read side: addresses, account decoding, squadron and proposal loading, status, stale and time-lock logic ([packages/squads/src/read](/packages/squads/src/read)).
- Squads write side: create proposal (inline, lookup table or buffer), vote, execute with a venue prelude, compute limits from simulation ([packages/squads/src/write](/packages/squads/src/write)).
- Squads config proposals: members, threshold, time lock, rent collector, spending limits ([packages/squads/src/config](/packages/squads/src/config)).
- Squads health checks H1 to H7, including durable-nonce detection ([packages/squads/src/health](/packages/squads/src/health)).
- Squadron discovery by member key ([packages/squads/src/discover](/packages/squads/src/discover)).
- Squadron creation with safe defaults ([packages/squads/src/create](/packages/squads/src/create)).
- Proposal close and rent reclaim ([packages/squads/src/close](/packages/squads/src/close)).
- Transaction check: `verifyPrepared`, the last check before a key signs, and the proposal-only guard ([packages/txcheck](/packages/txcheck)).
- Decoder registry: stored-message decoding with lookup-table resolution; System, SPL Token, Token-2022, ATA, ComputeBudget and Memo; danger flags such as authority change and unknown program ([packages/decode/src/core](/packages/decode/src/core)).
- Config action decoding with before and after values ([packages/decode/src/config](/packages/decode/src/config)).
- Simulation as the vault before approval and of the real execute after it, with balance diffs and typed venue errors ([packages/decode/src/simulate](/packages/decode/src/simulate)).
- One wording table that the web, Android and iOS clients all render decoded actions from ([packages/decode/src/words](/packages/decode/src/words)).
- Exact-decimal maths: NAV, gross and net exposure, hedge sizing, collateral, liquidation distance, carry, stress scenarios, runway and concentration ([packages/risk](/packages/risk)).
- Prices: CoinGecko adapter, composite readings with provider disagreement and staleness, and keyless prices from venue oracles usable in the browser ([packages/market/src/coingecko](/packages/market/src/coingecko), [packages/market/src/composite](/packages/market/src/composite), [packages/market/src/keyless](/packages/market/src/keyless)).

**Venues**

- Venue registry and the `PerpsVenue` conformance tests; a venue trades only when its gate file under `proof/gates/` records a pass ([packages/venues](/packages/venues)).
- Jupiter Perps read: custodies, vault positions, PnL, liquidation price, borrow rate, fees, quote ([packages/venue-jupiter/src/read](/packages/venue-jupiter/src/read)).
- Jupiter Perps write: open and close builders, request decode, settlement tracker (waiting, filled, refunded) ([packages/venue-jupiter/src/write](/packages/venue-jupiter/src/write)).
- Percolator read: markets, AMM state, close-path indicator, portfolio discovery, margin and liquidation price ([packages/venue-percolator/src/read](/packages/venue-percolator/src/read)).
- Percolator write: open, close, exit and a bilateral mode, with a 5 USDC collateral cap ([packages/venue-percolator/src/write](/packages/venue-percolator/src/write)).
- Phoenix read: markets and funding ([packages/venue-phoenix/src/read](/packages/venue-phoenix/src/read)).
- Phoenix write: deposit, market order, reduce-only close, withdraw, decode ([packages/venue-phoenix/src/write](/packages/venue-phoenix/src/write)).

**Web app** ([apps/web](/apps/web))

- Shell: wallet-standard wallets including the mobile wallet adapter, watch-only mode, settings with the two-endpoint pair, screens registered by folder ([apps/web/src/app](/apps/web/src/app)).
- Data layer: one hook interface with a live provider that reads the chain through `readVerified` ([apps/web/src/data](/apps/web/src/data)).
- Connect, settings, squadrons (discovery, import, QR hand-off) and notification settings ([apps/web/src/features/connect](/apps/web/src/features/connect), [apps/web/src/features/settings](/apps/web/src/features/settings), [apps/web/src/features/squadrons](/apps/web/src/features/squadrons), [apps/web/src/features/notifications](/apps/web/src/features/notifications)).
- Overview ([apps/web/src/features/overview](/apps/web/src/features/overview)) and Assets ([apps/web/src/features/assets](/apps/web/src/features/assets)).
- Proposals list and decoded detail, with the venue panel showing exposure before and after ([apps/web/src/features/proposals](/apps/web/src/features/proposals), [apps/web/src/panels/venue](/apps/web/src/panels/venue)).
- Sign flows: approve, reject, cancel, execute after the countdown, settlement states ([apps/web/src/features/sign](/apps/web/src/features/sign)).
- Send SOL and SPL tokens ([apps/web/src/features/send](/apps/web/src/features/send)).
- Hedge planner ending in a hedge proposal ([apps/web/src/features/hedge](/apps/web/src/features/hedge)).
- Positions with close ([apps/web/src/features/positions](/apps/web/src/features/positions)) and Risk ([apps/web/src/features/risk](/apps/web/src/features/risk)).
- Members and Health, read only ([apps/web/src/features/members](/apps/web/src/features/members), [apps/web/src/features/health](/apps/web/src/features/health)).
- Landing on a watch-only squadron, and the Proof page ([apps/web/src/features/landing](/apps/web/src/features/landing), [apps/web/src/features/proof](/apps/web/src/features/proof)).
- Design tokens and the web component kit, including hold-to-confirm ([packages/ui-tokens](/packages/ui-tokens), [packages/ui-web](/packages/ui-web)).

**Android app** ([apps/android](/apps/android))

- chaincore, a plain Kotlin library: RPC with the two-endpoint check ([apps/android/chaincore/rpc](/apps/android/chaincore/rpc)), Squads account decoders ([apps/android/chaincore/accounts](/apps/android/chaincore/accounts)), approve, reject, cancel, execute and create builders ([apps/android/chaincore/tx](/apps/android/chaincore/tx)), decoders for the core programs, Squads config, Jupiter Perps, Percolator and Phoenix ([apps/android/chaincore/decode](/apps/android/chaincore/decode)), and models generated from the shared schema ([apps/android/chaincore/model](/apps/android/chaincore/model)).
- App shell with screens and panels registered by folder ([apps/android/app/src/main/kotlin/com/opensquadron/app/shell](/apps/android/app/src/main/kotlin/com/opensquadron/app/shell)).
- Compose kit, including hold-to-confirm ([apps/android/app/src/main/kotlin/com/opensquadron/app/ui/kit](/apps/android/app/src/main/kotlin/com/opensquadron/app/ui/kit)).
- Wallet bridge over Mobile Wallet Adapter 2.0.8 with Seed Vault Wallet first in the picker, and a biometric app lock ([apps/android/app/src/main/kotlin/com/opensquadron/app/wallet](/apps/android/app/src/main/kotlin/com/opensquadron/app/wallet), [apps/android/app/src/main/kotlin/com/opensquadron/app/auth](/apps/android/app/src/main/kotlin/com/opensquadron/app/auth)).
- Data layer: chain reads through chaincore with the two-endpoint check, and read models from the server ([apps/android/app/src/main/kotlin/com/opensquadron/app/data](/apps/android/app/src/main/kotlin/com/opensquadron/app/data)).
- Sign flow logic: approve, reject, cancel, execute after the countdown with the execute simulation as a gate, one transaction per wallet session ([apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign](/apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign)).
- Release pipeline that signs the APK and publishes it with a checksum ([apps/android/release](/apps/android/release), [.github/workflows/android-release.yml](/.github/workflows/android-release.yml)).

**Server** ([apps/server](/apps/server))

- Core: configuration, SQLite store, Sign In With Solana sessions, on-chain member check, rate limit, routers mounted by folder ([apps/server/src/core](/apps/server/src/core)).
- Market routes over CoinGecko and keyless prices ([apps/server/src/routes/market](/apps/server/src/routes/market)).
- Read routes for phones: overview, positions, risk, health ([apps/server/src/routes/read](/apps/server/src/routes/read)).
- RPC proxy with a method allow-list and rate limit ([apps/server/src/routes/rpc](/apps/server/src/routes/rpc)).
- Proposal watcher and notifier: Telegram, FCM sender, signed webhook ([apps/server/src/watcher](/apps/server/src/watcher), [apps/server/src/notify](/apps/server/src/notify)).
- Self-hosting: Docker Compose, Caddy snippet, health check, deploy script ([apps/server/ops](/apps/server/ops)).

**Proof and test tooling**

- Squads golden vectors generated by `@sqds/multisig` itself, and decode vectors for the core programs, Jupiter Perps, Percolator and Phoenix ([packages/vectors](/packages/vectors)).
- In-process chain harness: Squads and recorded venue programs in LiteSVM ([packages/testkit](/packages/testkit)).
- Differential decode: the TypeScript, Kotlin and Swift decoders produce identical JSON across 783 cases, 550 of them generated messages ([tools/proof/diff](/tools/proof/diff), [tools/proof/diff-swift](/tools/proof/diff-swift), [proof/diff](/proof/diff)).
- Mainnet gate tools and their results, one per open question about a venue or the Squads program ([tools/gates](/tools/gates), [proof/gates](/proof/gates)).
- Live venue runs through the project's own packages: Jupiter, Percolator, Phoenix ([tools/proof/ven02](/tools/proof/ven02), [tools/proof/ven04](/tools/proof/ven04), [tools/proof/ven07](/tools/proof/ven07)).
- Device gate server that builds the transactions device tests sign ([tools/gate-server](/tools/gate-server)).
- Adversarial maths and mutation tests for the risk package ([tools/qa/cut1](/tools/qa/cut1)).
- `npm run verify`: offline checks and a live check of every signature under `proof/` ([scripts/verify.mjs](/scripts/verify.mjs), [scripts/verify](/scripts/verify)).
- Repository guards: ownership, frozen files, import boundaries, text gate, secret scan ([scripts/guards](/scripts/guards)).
- CI fast gate on hosted runners ([.github/workflows/fast.yml](/.github/workflows/fast.yml)).

**Built in the same window for later cuts (not part of this submission)**

- CoinMarketCap adapter and server routes ([packages/market/src/cmc](/packages/market/src/cmc), [apps/server/src/routes/market-cmc](/apps/server/src/routes/market-cmc)).
- Intelligence checks, market checks and token checks, with the server route and the web panel ([packages/intel](/packages/intel), [apps/server/src/routes/intel](/apps/server/src/routes/intel), [apps/web/src/panels/intel](/apps/web/src/panels/intel), [apps/web/src/features/intel](/apps/web/src/features/intel)).
- Market screens in the web app ([apps/web/src/features/market](/apps/web/src/features/market)).
- Swap builder for Jupiter aggregator routes inside a vault transaction ([packages/swap](/packages/swap)).
- Policy schema and evaluator ([packages/policy](/packages/policy)) and the web Policy screen ([apps/web/src/features/policy](/apps/web/src/features/policy)).
- Propose-only treasury agent: tools, model providers, runner, guard, auditor, briefing ([packages/agent](/packages/agent)), its server host and routes ([apps/server/src/agent-host](/apps/server/src/agent-host), [apps/server/src/routes/agent](/apps/server/src/routes/agent)), and the web "Why" panel ([apps/web/src/panels/why](/apps/web/src/panels/why)).
- MCP surface: 13 tools, OAuth 2.1 with Sign In With Solana, local stdio mode ([packages/mcp](/packages/mcp), [apps/server/src/mcp-host](/apps/server/src/mcp-host)) and the web setup screen ([apps/web/src/features/mcp](/apps/web/src/features/mcp)).
- Web screens for creating a squadron, member changes, activity and rent reclaim, transaction import and the address book ([apps/web/src/features/create](/apps/web/src/features/create), [apps/web/src/features/members-change](/apps/web/src/features/members-change), [apps/web/src/features/activity](/apps/web/src/features/activity), [apps/web/src/features/import](/apps/web/src/features/import), [apps/web/src/features/addressbook](/apps/web/src/features/addressbook)).
- iOS: app shell and kit ([apps/ios/App](/apps/ios/App)) and ChainCore in Swift with RPC, accounts, transactions, decoders and models ([apps/ios/ChainCore](/apps/ios/ChainCore)).

### Reused open-source parts

- `@sqds/multisig` 2.1.4 (MIT): Squads v4 instructions, accounts and PDAs in the TypeScript packages, and the oracle that generates the golden vectors ([packages/vectors/src/squads](/packages/vectors/src/squads)).
- Squads public-v4-client at commit `02bbd7d4` (MIT): the describe and stored-message decompile modules, adapted, with the licence kept beside them ([packages/decode/src/core/LICENSE.public-v4-client](/packages/decode/src/core/LICENSE.public-v4-client)); the Android and iOS decoders follow the same source under the same notice ([apps/android/chaincore/decode/core/LICENSE.public-v4-client](/apps/android/chaincore/decode/core/LICENSE.public-v4-client), [apps/ios/ChainCore/Sources/Decode/LICENSE.public-v4-client](/apps/ios/ChainCore/Sources/Decode/LICENSE.public-v4-client)).
- percolator-cli at commit `dc6bdde` (Apache-2.0): vendored files for Percolator instruction layouts ([packages/venue-percolator/vendor](/packages/venue-percolator/vendor), [NOTICE](/NOTICE)).
- Jupiter Perpetuals Anchor IDL, read from the IDL account the program publishes on mainnet (no licence stated with it), decoded with `@coral-xyz/anchor` 0.32.1 (MIT OR Apache-2.0) ([packages/vectors/src/decode-jupiter/fixtures/published-idl.json](/packages/vectors/src/decode-jupiter/fixtures/published-idl.json)).
- Wallets: `@solana/wallet-adapter-base` 0.9.28 and `@solana/wallet-adapter-react` 0.15.40 (Apache-2.0), `@solana-mobile/wallet-standard-mobile` 0.7.1 (Apache-2.0) on the web; Mobile Wallet Adapter `clientlib-ktx` 2.0.8 on Android ([apps/android/app/src/main/kotlin/com/opensquadron/app/wallet/README.md](/apps/android/app/src/main/kotlin/com/opensquadron/app/wallet/README.md)).
- Crypto and chain libraries: `@noble/curves` 2.4.0 (MIT) for Ed25519 checks of wallet signatures in the web app; `@solana/web3.js` 1.99.0 (MIT); `@solana/spl-token` 0.4.15 (Apache-2.0).
- Test harness: LiteSVM 1.6.3 (MIT), and harness code adapted from the project's own simulation spike under the ISC licence, with Solana program binaries recorded from mainnet as test inputs ([packages/testkit/NOTICE](/packages/testkit/NOTICE)).
- Fonts: Archivo and Martian Mono (SIL OFL 1.1) ([NOTICE](/NOTICE)).
- No code from the author's earlier products is included; the notices where that reuse was considered say so ([packages/testkit/NOTICE](/packages/testkit/NOTICE), [packages/txcheck/README.md](/packages/txcheck/README.md)).
- Every version is recorded in [package-lock.json](/package-lock.json).

### Proof

These transactions are on Solana mainnet today. Each was sent by a gate or live-proof run and is recorded in a file under [proof](/proof).

Jupiter Perps through the project's own packages, on a test squadron with 3 members, threshold 2 and a 60 s time lock ([proof/ven02.json](/proof/ven02.json), squadron settings in [proof/rig.json](/proof/rig.json)):

- [4sb1Ezwc...JPhp5](https://solscan.io/tx/4sb1Ezwczk8bpk6jc4aVbhSH2KHyP4CcLSeAwYurHeJhiaQEgjDFMvTEATj1fsLBNDnZFXt7Ke3J9gW5evuJPhp5): a member key that holds only the Initiate permission creates the open-short vault transaction and its proposal.
- [2YHQh2rc...W9CT4](https://solscan.io/tx/2YHQh2rcBF5xuP3pPJGLajP378DbgEamWeZwdNSAuSKC3kAf3dhSqc4H4yQ4Jyn3tZmW9dWapeGHauhXij5W9CT4): the first voter approves.
- [3j9A3c4K...83SQM](https://solscan.io/tx/3j9A3c4KR2Vce8t8QU5q7fMh6gGZwUMuZhAzctUq4vYq8w4riRMNr6xeN4FD3t9P9avpo7NKbNXcpKgd4uZ83SQM): the second voter approves, reaching the threshold.
- [3brpFT63...adJLW5](https://solscan.io/tx/3brpFT636g4UKSbksfWNXvNyxU9rFjJ4ud4goWugBwuFnuPVywUig1xj4eKRmtF9EeHAwg3XufPEw2CS8UadJLW5): execute after the time lock; the vault places the Jupiter increase request by CPI.
- [4kEYaN95...GpCNfs](https://solscan.io/tx/4kEYaN95zDFLLxAfKjd4hDPq3Cpbq9gPzR6p1yNuqoHBi7H3Z9NCcW5W2SGXhWvKUYCiW34ptv3mwYUuaxGpCNfs): a Jupiter keeper fills the vault's request; the position's owner is the vault.
- [CTPARkRZ...SsYrnAB](https://solscan.io/tx/CTPARkRZ8d2uVqqoEF65ZWZAfKctAkG6XgZFAK2Q1RMpx96zjvyAt4rYTwWV8dWDQ8PpR9ZjUGbmhgZgSsYrnAB): execute of the close proposal after the same two approvals.
- [3TaCZzcA...DajNSDam](https://solscan.io/tx/3TaCZzcApUejFHJJRf4Tt24e3tWqGuYCLNcHn2NfqDoTrJhrXedkU3sWfTZkcc9Wasg4QBCYgLYBVSzpDajNSDam): a Jupiter keeper fills the close and the vault's short goes to zero.

Jupiter Perps gate, from a 1-of-1 vault built with `@sqds/multisig` directly ([proof/gates/j1.json](/proof/gates/j1.json)):

- [3KUuZjFL...rnHcZoxD3](https://solscan.io/tx/3KUuZjFLEoL2FjBBkvKFu4Y4BFveqNWK8F6RRhDKXARQ5t8b88gdhaYyF34WHjPuTsJbXZ5dRLm1CfLrnHcZoxD3): a keeper fills a short opened by a Squads vault, showing that Jupiter Perps accepts a vault PDA as position owner.
- [65higD55...KPg53G](https://solscan.io/tx/65higD55YvHpJwzoVJyMxxUKz7PNkfAK6HofSPPothkRc6xEMLdjWpHASiEUW2PAVGzcd8hrshR89sJZNGKPg53G): a request with an unfillable limit price is refunded to the vault by the keeper.

Phoenix through the project's own packages, from a 1-of-1 vault ([proof/ven07.json](/proof/ven07.json)):

- [HYiAKGXK...taAug5L](https://solscan.io/tx/HYiAKGXKA94bb2J8nuN599jqXEe7KQFLePyDTH35gih5gBMB6RRQDgjacQKnfGWFgJ41c4n28o2N65cxtaAug5L): the vault sells 0.01 SOL on Phoenix and the order fills in the same transaction.
- [31QMaNN5...hKcLix2a](https://solscan.io/tx/31QMaNN5g7d2zSbBqN3ZYZ1CqcBs1xSDdUtTQCC1CW5Y483t8CjbWyvNRoz6hSCD4VSPKgnczZSGb8YxhKcLix2a): the vault closes it with a reduce-only buy.

Percolator through the project's own packages, from a 1-of-1 vault trading against the project's own counterparty portfolio ([proof/ven04.json](/proof/ven04.json)):

- [2UvGzbA4...GeuZ](https://solscan.io/tx/2UvGzbA4Q2B9nMeHcWYrpjKV45Y2Ly4RWNQMqb3kaGf5QQMELxw1LQe4mqMnw2i8K9g4hMhT7mkDeUPFWpwzGeuZ): the vault opens a short leg in a portfolio whose owner is the vault PDA.
- [gPucVNUm...pNPZ12BZ](https://solscan.io/tx/gPucVNUmeYvuuoD4uyUVRyUGTvEaQLpLBj3JbVdbNdYgPucmdMSoE1AzBhhTfHTWvPC8cmEbPtNfQWxpNPZ12BZ): the vault closes the leg and is flat.

The full Cut 1 proof run is recorded in [proof/cut1/](/proof/cut1/) and verified by `npm run verify`.

### Why Solana

A Squads v4 multisig keeps its proposals, approvals and time lock in on-chain accounts, so the members' clients coordinate through the chain and need nothing but an RPC endpoint ([docs/architecture/signing-path.md](/docs/architecture/signing-path.md)). The Squads program enforces member permissions itself: in the Jupiter run above, a key with only the Initiate permission created the proposal and two voters approved it ([proof/rig.json](/proof/rig.json), [proof/ven02.json](/proof/ven02.json)). The vault reaches perpetuals venues by CPI from `vault_transaction_execute`, so the position belongs to the vault PDA; the runs above show this on Jupiter Perps, Phoenix and Percolator. Creating that 945-byte open-short proposal cost its creator 0.00642204 SOL in fee and account rent ([proof/ven02.json](/proof/ven02.json)). A member key can live in the Seeker's Seed Vault and sign through Mobile Wallet Adapter ([apps/android/app/src/main/kotlin/com/opensquadron/app/wallet](/apps/android/app/src/main/kotlin/com/opensquadron/app/wallet)).

### Security

Before a member signs, the client checks three things.

- **Two independent endpoints must agree.** The multisig, proposal and vault transaction accounts, and every lookup table they name, are read from two RPC endpoints on different registrable domains and compared byte for byte. A mismatch is a stop that cannot be acknowledged ([packages/solana/src/client.ts](/packages/solana/src/client.ts), [apps/android/chaincore/rpc](/apps/android/chaincore/rpc)).
- **The device decodes the transaction itself.** The inner message is decoded on the signing device from the accounts it read, the Squads addresses are re-derived locally, and the transaction to sign is built and checked on the device before the wallet opens ([packages/decode/src/core](/packages/decode/src/core), [packages/txcheck/src/verify.ts](/packages/txcheck/src/verify.ts), [apps/android/chaincore/decode](/apps/android/chaincore/decode)).
- **Unknown instructions cannot be approved.** An instruction no decoder knows is shown raw and flagged `UNKNOWN_PROGRAM`, and approve and execute are blocked for that proposal ([apps/web/src/features/sign/model.ts](/apps/web/src/features/sign/model.ts), [apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignUiState.kt](/apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignUiState.kt)).

No server holds a user key; the order of checks is in [docs/architecture/signing-path.md](/docs/architecture/signing-path.md).

Review reports:

- Core signing path, web app and shared TypeScript packages ([docs/security-review/core.md](/docs/security-review/core.md)): the report ends with `COUNTS block=0 high=0 medium=0 low=0`: no finding is open after the residual fix. An independent residual check found the seven items the re-review had left unverified closed except one medium fault, a recheck cap on the Execute check; that last fix is verified by its regression tests and has not been re-reviewed independently.
- Agent surface ([docs/security-review/agent.md](/docs/security-review/agent.md)): the last of its 5 count lines is `COUNTS5 block=0 high=0 medium=1 low=1`.
- Android signing path ([docs/security-review/android.md](/docs/security-review/android.md)): the last review pass in the report ends with `COUNTS4 block=0 high=0 medium=0 low=4`. Fix round 4, recorded after that pass, addresses AND-07, AND-12 and AND-13 and lists AND-04 as left open.
- Web signing path ([docs/security-review/web-sign-followup.md](/docs/security-review/web-sign-followup.md)): the last review count it records is `COUNTS block=0 high=0 medium=4 low=0` for review round 2, followed by a fix and regression tests for each of the 4 findings.

### Run it

Requirements: Node 24 and npm.

```sh
git clone https://github.com/chaintail/opensquadron.git
cd opensquadron
npm ci
npm run typecheck
npm test
```

Run the web app:

```sh
npm -w @opensquadron/web run dev      # http://localhost:5173
npm -w @opensquadron/web run build    # static build in apps/web/dist
```

Check the Squads golden vectors against a fresh run of the oracle:

```sh
node packages/vectors/src/squads/generate.ts --check
```

### Not in this cut

- iOS.
- The agent, the policy engine and MCP.
- CoinMarketCap and the intelligence panel. Cut 1 shows the decode, the "Simulated as vault" tag and the unknown-program flag.
- Swaps.
- Creating hedge proposals from the phone.
- Collateral changes on an open position.
- Spending-limit creation, batch payments, accounting export.
- Limit, take-profit and stop orders.
- Prediction markets and the pm-AMM bounty.
