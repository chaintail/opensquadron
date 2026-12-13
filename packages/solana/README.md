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

Signing reads accept 1 to 100 addresses in a single `getMultipleAccounts` snapshot
per endpoint. They require `confirmed` or `finalized` commitment and HTTPS,
except for loopback development endpoints. Provider independence is checked by
registrable domain (ICANN eTLD+1), rather than hostname. IP literals are compared
as normalized addresses. Different paths, credentials, ports, subdomains or
private hosting tenants under one registrable domain cannot form a pair.
`src/public-suffixes.json` bundles only the ICANN section of the
[Public Suffix List](https://publicsuffix.org/list/), with its original MPL-2.0
notice, version and source hash. The lookup algorithm is implemented here.
No runtime download or dependency change is needed.

The client tries pinned primary reads in configured order until one responds,
then selects the next independent endpoint. Once that pair is selected, neither
leg can switch endpoint, including on timeout, malformed response or a mismatch.
A failed second leg rejects; it does not try a third endpoint. Unavailable
primary candidates never count as verification evidence. The returned endpoint
pair identifies the two providers that actually supplied the compared accounts.
Domain separation cannot prove upstream independence behind unrelated proxies;
configure providers whose upstream operators are independently known.

Both endpoints fetch every requested address. Comparison covers existence, data
bytes, owner, lamports and executable state. A mismatch triggers exactly one
reread of the same pair with `minContextSlot` equal to the larger observed slot,
at the original commitment. Persistent mismatch returns `match: false` and no
account payloads. A final slot gap above 150 rejects even when bytes match.
Evidence hashes use SHA-256 of `0x00` for absence and of `0x01 || data` for an
existing account, so missing and zero-length accounts have distinct hashes.
The frozen `VerifiedRead` records only the first endpoint's slot; both slots are
checked internally. Recording the second slot requires the contract change
listed in [CHANGE-REQUESTS.md](./CHANGE-REQUESTS.md).

### Accounts that change every slot: the Clock rule

The Clock sysvar (`SysvarC1ock11111111111111111111111111111111`) holds the slot
and time of the bank that served the read, so two honest endpoints read at the
same moment differ byte for byte. `readVerified` still compares it byte for byte
and reports the mismatch. A signing decision that needs chain time uses
`readClock` instead, which applies one written rule in `src/clock.ts`:

1. Both legs of the same independent pair, at `confirmed` or `finalized`
   commitment, with context slots at most 150 apart (as for every signing read).
2. Each leg returns the 40-byte Clock account owned by
   `Sysvar1111111111111111111111111111111111111`, not executable.
3. The two Clock `slot` fields are at most 150 apart and the two
   `unix_timestamp` fields at most 150 seconds apart.
4. The result is the clock with the earlier timestamp. A "time has passed"
   decision taken on it holds on both endpoints; a leg ahead of the other can
   delay that decision but never advance it.

Any reading outside the rule returns `match: false` and no clock. The rule
covers the Clock sysvar only. Another account that differs between honest
endpoints needs its own written rule and tests; there is no list of accounts
exempt from comparison.

### Lookup tables for signing

`signingLookupTable(account, address)` accepts a table read by `readVerified`
only when it is the account for that address, is owned by the Address Lookup
Table program, is not executable, has the 56-byte header with an authority tag
of 0 or 1 followed by whole addresses, and is active. `decodeLookupTable` keeps
the owner and layout checks for the read path, where deactivated tables are
still shown.

### Endpoint pairs

`checkEndpointPair(first, second)` is the offline form of the pair check
`readVerified` makes before any request: each URL parses, is HTTPS unless
loopback, sits under a registrable domain, and the two registrable domains
differ. It returns `{ ok: true, domains }` or `{ ok: false, problem }` with
`invalid`, `insecure` or `sameDomain`, so settings can refuse a pair the signing
read would refuse.

Ordinary reads retry network errors, HTTP 408/429/5xx and transient node errors,
then try the next provider. Display readers with `projectionReads: true` skip
the remaining retries on an endpoint that returns HTTP 429 with a positive
`Retry-After`. An unpinned read may still try the next provider. A pinned read
reports `RateLimitedError.retryAt` to its caller. The transport schedules no
background read. Absent, invalid or elapsed waits retain the ordinary retry budget.
Malformed JSON or invalid batch IDs move directly to
the next provider without retrying the malformed provider. Pinned calls reject
protocol errors immediately. Invalid requests, authorization errors and
transaction errors do not trigger failover. Simultaneous reads batch in one
microtask, capped at 20 requests per envelope by default. Ordinary multiple-account
reads chunk at 100 addresses; signature status queries at 256. Order and null
entries are retained, but ordinary chunks may come from different slots.
The client retains no account cache. Timeouts cover each HTTP request and
response body. RPC redirects are rejected. URLs can contain credentials and
should not be displayed or logged; readings and verification evidence retain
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
  Before reporting expiry it rereads signature history on the endpoint that
  supplied the expired height. A known landing remains landed across subsequent
  null polls and can finalize after blockhash expiry. `sendAndConfirm`
  sends once through `send`, then uses this read-only polling loop.
- `getPriorityFee` returns an exact micro-lamport-per-compute-unit reading using
  an explicit nearest-rank percentile (default 75). Empty fee observations reject.

### Reading transaction history

`getTransactionVerified` requests JSON through transaction version 1 on both
providers. The result keeps the same instruction and account projection for
legacy, v0 and v1. A different envelope version, v1 header, recent blockhash
or resource budget prevents a match. Unknown versions and inconsistent message
shapes fail the read. The v1 priority fee is a total in lamports, compared at
full integer precision. See the [RPC field definitions](https://solana.com/developers/docs/rpc/http/gettransaction)
and the [versioned transaction formats](https://solana.com/developers/docs/core/transactions/versioned-transactions).

This check establishes provider agreement about a historical record. It
does not authorize a website request, determine an outgoing fee or add a
wallet signing format.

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

## Review follow-up

[CHANGE-REQUESTS.md](./CHANGE-REQUESTS.md) maps the signing review findings to
implemented behavior and the precise changes required outside this task's scope.
The FIX-RPC acceptance receipts under `proof/fix-rpc-*.json` pin the affected
source files, bundled suffix data and command logs. Earlier SOL-01 receipts are
historical evidence for the earlier inputs, not validation of the FIX-RPC changes.
Run `node packages/solana/proof/fix-rpc-verify.mjs` to compare those hashes.
The FIX-RPC checks are offline fixtures; no real transaction, paid API, live RPC
smoke, server or shared lease is used.
