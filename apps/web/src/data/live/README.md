# Browser live data

`createLiveProvider` implements the eighteen frozen data readers consumed by `DataProviderRoot`.
Select a provider at startup and mount that root inside `QueryClientProvider`. The app shell's
production startup still needs to pass this provider to `App`; that file belongs to WEB-01.

```ts
import { createLiveProvider } from "./data/live/index.ts";

const provider = createLiveProvider({
  rpcEndpoints: [publicRpcUrl, independentRpcUrl],
  serverUrl,
  squadrons: importedAddresses,
  venues: venueRegistry,
});
```

The endpoints must have different hosts. For deployed builds, `VITE_SERVER_URL` is baked in at build
time (`https://app.opensquadron.com` in `apps/web/ops/Dockerfile`), so default settings choose:
- **Primary**: `${serverUrl}/v1/rpc` (same-origin server RPC proxy; requires no SIWS session, protected
  by the same Cloudflare Access session on the deployed host; forwards 24 read methods plus
  `sendTransaction` and `simulateTransaction` in batches up to 10; bounded by core's per-peer limit
  `RATE_LIMIT_MAX=120` HTTP req / 60 s and proxy limits `RPC_PROXY_RATE_MAX=240` read / `20` send
  items / 60 s).
- **Secondary**: `https://solana-rpc.publicnode.com` on mainnet-beta (`https://api.devnet.solana.com`
  on devnet).
In local development (`VITE_SERVER_URL` unset), `serverUrl` is empty, `primary` keeps `PUBLIC_RPC[network]`,
and `secondary` stays `null` until configured in Connection settings (dev mode serves fixtures unless live
endpoints are configured).

### Browser-Origin public RPC measurement (5 read-only requests per endpoint)

Measured with `Origin: https://app.opensquadron.com` against every public endpoint already named in the
repository (`getMultipleAccounts(1)`, `getMultipleAccounts(5)`, `getSlot`, `getProgramAccounts`,
`getSignaturesForAddress` against rehearsal multisig `87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt`):

| Endpoint | `getMultipleAccounts(1)` | `getMultipleAccounts(5)` | `getSlot` | `getProgramAccounts` | `getSignaturesForAddress` | CORS |
|---|---|---|---|---|---|---|
| `https://api.mainnet-beta.solana.com` | 403 (Access forbidden) | 403 | 403 | 403 | 403 | `*` |
| `https://solana-rpc.publicnode.com` | **200** (142 ms) | **200** (29 ms) | **200** (20 ms) | 403 (`-32602` personal token) | **200** (22 ms) | `*` |
| `https://solana.api.onfinality.io/public` | 429 (`-32029`) | 429 | 429 | 429 | 429 | `*` |
| `https://solana.drpc.org` | 400 (paid plan) | 400 | 400 | 400 | 400 | `*` |
| `https://api.devnet.solana.com` | **200** (353 ms) | **200** (83 ms) | **200** (83 ms) | **200** (514 ms) | **200** (476 ms) | origin |
| `https://solana-devnet-rpc.publicnode.com` | 404 | 404 | 404 | 404 | 404 | none |

Additionally on `solana-rpc.publicnode.com`, `getTokenAccountsByOwner` returned HTTP 403 (`-32602 Request blocked`)
while `getTransaction` returned HTTP 200. Therefore `createLiveProvider` never sends indexed listing methods
(`getProgramAccounts`, `getTokenAccountsByOwner`) to `solana-rpc.publicnode.com`: listings go only to the
indexed-capable endpoint (`/v1/rpc` or a user's RPC) and every discovered account is re-read and verified
byte-for-byte on BOTH endpoints via `readVerified`.

An injected `rpc` must implement `Rpc`
and `getTokenBalances`. No credentials belong in this configuration. The browser runtime
initializes Buffer and the environment object required by Beet; `buffer` currently resolves
through the installed dependency graph and needs a direct web manifest dependency at the next
contract checkpoint.

The configured listing uses discovery or a watch address. The low-level provider also accepts a
fixed list, extra vault indexes and known agent keys. Vault zero and vaults referenced by spending
limits are always read.

An indexed result supplies candidate addresses. Each list read checks the member against a fresh
paired snapshot, even if the cached address and transaction index have stayed the same. An explicitly
watched multisig can also appear as itself. Independent watch and membership failures are reported
to opted-in rosters. Ordinary list reads reject an interrupted lookup. The default sweep checks both
layouts for the first ten member positions. Each manual continuation checks at most twenty further
layout offsets, or retries the remainder of an interrupted page. Refreshing an extended list checks
the known addresses without reissuing the later index queries. Starting over restores the initial scope.

Squads stores each member’s permissions on chain. Those permissions do not reveal whether a person
or an agent controls the key. Role-sensitive screens use the public agent endpoint only on Mainnet
and only for the app’s own service or its configured API. That lookup sends no sign-in credentials.
A recognized agent key can only lose options through this check. A registered key remains marked for
the tab even if the service later fails. Standalone use has no remote directory. Members must confirm
who controls each key independently. The public registration check cannot identify arbitrary external bots.
Positions cover every registered venue and selected vault, including read-only venues; a venue
failure propagates. Register every venue whose holdings should contribute to the projection.
Gate evidence continues to control the registry's trading status.

Account queries discover addresses. Snapshot, spending limits, selected proposals, transaction
accounts, lookup tables, token amounts and mint decimals come from two-endpoint verified reads.
Receipts are checked against the bytes. Verification uses groups of at most ten accounts, and
the default transport sends one RPC method per HTTP request to fit the keyless public services.
A mismatch is an error. Provider and Query caches are read projections; signing always requires
a fresh device-side read and its own simulation and hold-to-confirm gates.

SQ-01's `innerMessageB64` uses the SDK's compact message encoding. Config actions are decoded
against a fresh squadron snapshot. A config or vault message with lookup tables is rechecked with
its original multisig, proposal and transaction hashes. Both RPC hosts must have advanced past
any table extension that added a referenced entry. Token metadata is read at the verified floor.

Batch detail reads up to five ordered transactions at a time. A page checks the parent accounts,
progress and child addresses, including ephemeral signer derivations. Shared lookup tables are
verified once with the same page. A missing item, changed parent, different provider pair or
bad receipt withholds the page. A child cannot be signed or executed from the display. Any vote
to reject or cancel belongs to the parent proposal and requires a separate signing review.

Exact proposal, batch detail, intelligence, settlement and decision-only queries bypass the
two-second display cache on both the browser and its same-origin RPC relay. A refresh can show
a vote that landed just after the previous read. Ordinary list queries still share display data.

The first proposal page checks every proposal address in the latest fifty index numbers. An
indexed listing can also point to up to fifty older open decisions. It cannot certify an empty
window. Earlier pages move back fifty numbers at a time even across gaps left by closed accounts.
Activity and Proposals share older pages. Direct links check the requested proposal address.

Strict archive and decision reads verify every index through 10,000 on the two RPCs. Decision
reads can skip transaction bodies for terminal headers. The optional `maxProposalPages` setting
limits complete archives in groups of fifty. An approved vault or batch proposal can survive a
settings change. An approved stale config change cannot execute.

Above 10,000 indexes the two RPCs must independently list the same retained accounts for strict
reads. Returned proposal bytes are checked against the selected headers again when loading details.
A single index is insufficient for a complete export, health assessment or decision check. With
only one indexed connection, the roster and Home can still show balances and membership. Their
local `pendingScope: "recent"` marks counts that cover only the latest fifty index numbers.
The native client requests up to 100 addresses at a time and splits them to each provider's own
limit, including ten for PublicNode. Other RPC adapters use ten addresses per read.

Valuation first uses injected market data or the server's public `/v1/market` routes, then fills
missing or stale prices through keyless Jupiter and verified Pyth reads. Source, age, stale state
and endpoint survive. If a price fails, raw balances remain readable. Listed tokens and venue
equity require current positive readings for valuation. Unlisted tokens without a usable feed
remain visible without a dollar value and are excluded from the reported NAV.

NAV counts signed account equity once. Each venue and vault has a single margin row. Its
`valueUsd` carries net equity, including losses. The unsigned `amount` describes only a positive
claim expressed in USDC units. It never represents spendable cash. Only vault-held verified
stablecoins contribute to liquid reserves. Positions add notional to exposure, without counting
margin as a second spot holding.

The live reader uses the shared risk package to reprice raw vault units and reconcile signed
venue totals with the amounts shown in Assets and Positions. Treasury reports require fresh
evidence within 60 seconds, even if a feed permits older readings for price discovery.
The live reader accepts explicit equity or derives it from collateral plus unrealised PnL less
accrued fees across the account. Both must agree when available. A hypothetical close fee is
excluded. Missing account evidence, unsettled positions and conflicting amounts make the
projection unavailable. Raw positions and balances remain individually inspectable. Adapters
with idle collateral or flat portfolio accounts need to include them in `venueBalances`.
The registry forwards the optional oldest oracle timestamp from a position read. The result
keeps it distinct from the local read time and omits it if any contributing mark is unknown.

`intel` connects browser intelligence separately. Until connected, its hook returns an unavailable
error. Settlement requires a decoded, executed, single-venue proposal and an `executionSignature`
supplier; only the venue's actual result is returned. A proposal that has not executed or has no
venue action returns null. History, pools and global metrics require their market reader or server.
With no market server there are no server call-log entries. No server squadron projection enters
this provider, and it neither signs, sends nor simulates a transaction.

The repository boundary guard follows all re-exports in the market index and reports the existing
server credential name in `packages/market/src/cmc/index.ts`. A browser-safe public market export
is required from the market and contracts owners; deep imports are intentionally not used here.
The production bundle check also asserts that this name is absent from the emitted JavaScript.

Offline acceptance: `npm -w @opensquadron/web test` and `npm run typecheck`.
The provider contract test checks all eighteen results for both sources through TanStack Query.
The Chromium instrument runs snapshot, proposal, balance and list hooks through two intercepted
RPC transports. The production-entry bundle check excludes test data and server modules.

Explicit read-only mainnet acceptance: `node apps/web/src/data/live/mainnet.check.ts`.
This uses two keyless public RPC services and a public multisig identified by the Squads execution
signature in the perps scout. It paces requests within public service budgets and refuses every
RPC method outside its read allowlist. It writes account projections and receipts under `proof/`.
It sends no transaction and requires no key. Paid price-provider calls are outside this task.
