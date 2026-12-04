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

The endpoints must have different hosts. The hosted read endpoint can be an absolute URL to
`/v1/rpc`, paired with the user's public RPC endpoint. An injected `rpc` must implement `Rpc`
and `getTokenBalances`. No credentials belong in this configuration. The browser runtime
initializes Buffer and the environment object required by Beet; `buffer` currently resolves
through the installed dependency graph and needs a direct web manifest dependency at the next
contract checkpoint.

Only imported squadron addresses are listed. A `squadrons(context)` supplier can connect the
discovery package after its gate is settled. Configure additional `vaultIndexes` and known
`agentKeys` explicitly. Vault zero and vaults referenced by spending limits are always read.
Positions cover every registered venue and selected vault, including read-only venues; a venue
failure propagates. Register every venue whose holdings should contribute to the projection.
Gate evidence continues to control the registry's trading status.

Account queries discover addresses. Snapshot, spending limits, selected proposals, transaction
accounts, lookup tables, token amounts and mint decimals come from two-endpoint verified reads.
Receipts are checked against the bytes. Verification uses groups of at most ten accounts, and
the default transport sends one RPC method per HTTP request to fit the keyless public services.
A mismatch is an error. Provider and Query caches are read projections; signing always requires
a fresh device-side read and its own simulation and hold-to-confirm gates.

SQ-01's `innerMessageB64` uses the SDK's compact message encoding. Vault messages decode locally
with verified lookup tables and token metadata. Config action decoding awaits DEC-02, and batch
expansion needs a reader integration;
their views retain the chain receipts and an explicit danger flag. No simulation is inferred.
Proposal history is read newest first in pages of fifty, up to `maxProposalPages` (default twenty).
Exceeding that bound or SQ-01's fallback scan bound raises an error instead of claiming a complete
count. Closed accounts are absent. Individual proposal indexes remain exact integer strings.

Valuation first uses injected market data or the server's public `/v1/market` routes, then fills
missing or stale prices through keyless Jupiter and verified Pyth reads. Source, age, stale state
and endpoint survive. When prices fail, raw balances remain readable; complete NAV and risk fail
until every balance has a fresh price. Money never passes through a JavaScript number.

NAV and exposure use `@opensquadron/risk`. Complete venue account equity must be supplied by
`venueBalances`, including idle collateral and flat portfolios, counted once per account.
Position collateral cannot stand in for account equity: Percolator shares capital between legs
and Jupiter's equity includes borrowing liabilities. If filled positions exist without this
input, overview and risk return an unavailable error. Venue margin and liquidity assumptions
come from `treasury(input, context)`. Without that input, a spot-only portfolio counts native SOL
as liquid, uses zero venue margin and reports no stress scenarios. Zero monthly spend has no
runway. These limits should be replaced by the full treasury projection when RISK-03 lands.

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
