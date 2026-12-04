# Solana RPC

`SolanaRpc` implements the frozen `Rpc` contract. Import shared data types from
`@opensquadron/contracts`. Construction takes an ordered array of HTTP(S) endpoint
URLs and optional `commitment`, `timeoutMs`, `retries`, `retryDelayMs`, `batchSize`
and Fetch implementation. The default commitment is `confirmed`.

```ts
import { SolanaRpc, decodeLookupTable } from '@opensquadron/solana';

const rpc = new SolanaRpc([publicEndpoint, independentEndpoint]);
const { accounts, read } = await rpc.readVerified(signingAccounts);
if (!read.match) throw new Error('The RPC endpoints disagree. Signing stopped.');
// Decode these verified payloads on the signing device. A lookup table is decoded
// with decodeLookupTable(verifiedTableAccount), rather than getLookupTable().
```

Signing reads are pinned to the first endpoint and the first endpoint with a
different hostname. Neither side can fail over. Configure genuinely independent
providers; distinct hostnames alone cannot establish who operates the upstream.
Alternate paths, keys and ports on one hostname do not form a verifying pair.
Both sides fetch every requested address, using base64 account data. Comparison
covers existence, data bytes, owner, lamports and executable state; different
slots do not imply different bytes. A mismatch returns `match: false`, hashes of
the first endpoint's account data, and an empty account payload array. A request
failure or malformed response rejects. Neither outcome may unlock signing.
Missing accounts hash the empty byte string; the comparison distinguishes missing
accounts from existing accounts with empty data. Hashes and slots describe the
first endpoint; the pair's endpoints and match result accompany them.

Ordinary reads retry network errors, HTTP 408/429/5xx and transient node errors,
then try the next provider. Invalid requests, authorization errors, malformed
responses and transaction errors do not trigger failover. Simultaneous read
requests batch in one microtask, capped at 20 requests per envelope by default.
Multiple-account reads chunk at 100 addresses; signature status queries at 256.
Order and null entries are retained. Different chunks may come from different
slots. The client retains no account cache. Timeouts cover each HTTP request and
response body. RPC redirects are rejected. URLs can contain credentials and should
not be displayed or logged; `Reading.endpoint` and verification evidence retain
the configured URLs as required by the contracts.

All RPC numeric tokens enter as strings before JSON decoding. Slots, heights and
compute units are checked safe integers. Lamports, token amounts and priority
fees stay decimal strings, with BigInt used for exact comparisons and extraction.
The additional helpers implement the task's operations:

- `getSolBalance` returns a `Reading<U64>` in lamports, including the endpoint
  that supplied the result.
- `getTokenBalances` reads raw accounts under both token programs, validates
  ownership and token-account type, and returns raw amount readings. Token-2022
  extensions remain in account bytes; transfer fees and withheld/confidential
  balances are not added to the base spendable amount.
- `associatedTokenAddress` derives the ATA with either token program and accepts
  off-curve vault owners. It does not create an account or send instructions.
- `getLookupTable` fetches a table on the read path. For signing, include its
  address in `readVerified` and pass the matched payload to `decodeLookupTable`.
- `simulate` implements the contract's flags and post-state collection. It never
  builds an inner-message envelope or claims a keeper fill or an execute pass.
- `simulateWithDiffs` observes pre-state, simulates with a minimum slot, then reads
  mint decimals for token diffs. All calls stay on the primary endpoint. Raw
  `before`/`after` amounts and asset decimals use the contracts' diff shape. SOL
  rows include rent. Failed simulations return no asserted diffs. Successful
  simulations that omit requested post-state reject. Pre-state and simulation
  banks are separate observations: concurrent chain activity can affect diffs.
- `send` submits only the supplied transaction bytes; no key material is held.
  Transient transport retries may resubmit identical signed bytes, preserving the
  signature. A deterministic preflight failure is never retried.
- `confirm` polls status history to the requested commitment, rejecting execution
  errors, unlanded expired blockhashes and polling timeout. In-flight RPC attempts
  use the transport timeout; the polling deadline does not cancel those attempts.
  Landed transactions can finalize after blockhash expiry. `sendAndConfirm`
  sends once through `send`, then uses this read-only polling loop.
- `getPriorityFee` returns an exact micro-lamport-per-compute-unit reading using
  an explicit nearest-rank percentile (default 75). Empty fee observations reject.

## Validation

Run from the repository root, on Node 24:

```sh
npm -w @opensquadron/solana test
npm run typecheck
node packages/solana/scripts/check.mjs acceptance npm -w @opensquadron/solana test
node packages/solana/scripts/check.mjs smoke-rpc node packages/solana/scripts/smoke-rpc.ts
```

The tests use an in-process Fetch implementation. They bind no port, need no API
key and perform no network access or real transaction submission. The separate
smoke script makes a read-only public RPC call for the Squads ProgramConfig,
checking its PDA, owner, discriminator and layout, and recording its exact fee.
It defaults to the public Solana mainnet endpoint; `SOLANA_RPC_URL` can select
another public, unmetered endpoint. No signing capability is used by this script.

The check wrapper writes full logs and source-pinned JSON receipts under `proof/`
and prints a single outcome line with counts, receipt SHA-256 and duration.
`node packages/solana/scripts/verify-receipts.mjs` checks recorded logs, input
hashes and declared smoke output without printing their contents.

## Contract change requests

The workspace manifests and shared contracts are frozen and remain unchanged.
The contracts owner needs to add the root script
`"smoke:rpc": "node packages/solana/scripts/smoke-rpc.ts"` so the plan's exact
`npm run smoke:rpc` spelling works. The direct command above already runs.
The task requires helpers beyond the minimal `Rpc` contract. Their methods and
inferred return types are implemented here without redefining shared types;
the contracts owner should declare the balance, ATA, lookup-table, diff,
confirmation and priority-fee helper interfaces before consumers share them
across app boundaries. Signing-path review by another model family remains a
merge-stage requirement in PLAN section 8.3; local tests do not substitute for it.
