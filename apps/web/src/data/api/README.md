# Web data

Import hooks and `DataProviderRoot` from `src/data/api/index.ts`. All 18 names,
parameters and payloads come from `@opensquadron/contracts` `DataHooks`.
Each hook returns a TanStack `UseQueryResult`: check `isPending`, `isError`,
and `isSuccess` before reading `data`. An optional second argument,
`{ enabled: false }`, waits for a selection or a dependent read.

Roster screens use `useAvailableSquadrons({ owner })` with the active watch
or wallet identity, or null when disconnected. Preserve `unavailable` rows
separately. A reported `search` describes the member positions checked and
any independent direct-address or member failure. Only `next` determines
whether the action should retry a failed search or continue deeper.

Call `advance()` from that explicit action and show `progress` while
`searching`. A failed page leaves earlier matches visible. `cancelSearch()`
stops the current page. After extension, `refetch()` rechecks known addresses
and `restartSearch()` starts over at the first position. Results stay scoped
to the provider and identity in the current query client. Ordinary
`useSquadrons()` keeps its strict contract and receives no partial callback.

The app chooses one stable `DataProvider` instance at startup. Mount
`DataProviderRoot` inside its existing `QueryClientProvider`:

```tsx
<DataProviderRoot provider={provider}>
  {children}
</DataProviderRoot>
```

There is no default source or environment switch. The API entry has no import
of fixture data. WEB-02b implements the same generic `read(name, params,
{ signal })` interface; the mapped `DataReaders` type can check its full method
table. Providers must forward the abort signal to underlying reads and create
a new instance when their endpoints, network or identity scope change.
The shell also clears its cache when endpoints change.

Cache keys include provider identity, hook name and a detached copy of every
parameter. A new source cannot inherit another source's cached success. The
shell owns freshness and retry settings for queries.

### One Activity range

`useReadActivityRange()` returns a stable function for the selected provider.
Call `readRange({ multisig, from, to, highest }, signal)` only when a person
requests a check. All three proposal numbers are positive canonical decimal
strings. Use the observed transaction index for `highest` and include up to
500 consecutive proposal numbers, counting both ends.

If the displayed group needs checking first, use the callback returned by
`useReadActivityGroup()` with `(multisig, signal)`. Compare its fresh snapshot
with the selected group. This read leaves subscribers to `useSquadron` alone
so a range check cannot start a whole archive refresh.

Each call checks its own scope without a query cache or automatic retry.
Switching the provider or unmounting cancels the call. The provider must
confirm the same group, bounds, ceiling, checked count, retained indexes and
independent source pair. An empty array succeeds only with confirmed gaps.
Treat the result as a separate, time-limited observation of that range.
Never pass it to a whole-ledger export, reclaim, decision or signing flow.

These are read projections. Cached proposal content, `read.match`, and
simulation verdicts never authorise a signature. The signing flow must freshly
read both independent RPC endpoints, compare bytes on the device, decode and
simulate there, and keep confirmation locked on any mismatch.

For offline screen development, explicitly import `createFixtureProvider`
from `src/data/fixture/index.ts`. The provider validates and preserves the four
contract fixtures, with fixed projections for missing read models. It returns
new objects per read. `createFixtureData()` produces an isolated, typed dataset
that tests can edit before passing it to `createFixtureProvider(data)`.

Missing squadrons, proposals and vaults throw `FixtureDataError` with
`NOT_FOUND`. Missing prices are omitted, missing pools and intelligence are
empty arrays, and an existing proposal with no recorded settlement returns
`null`. A missing price-history series throws `UNAVAILABLE`.
Health selects the contract's `HEALTH` findings; intelligence is scoped to the
proposal. The call log is empty because this provider makes no live calls.
Market readings retain their fixed timestamp and endpoint; they are never
restamped as current data. Venue status is offline scenario data and does not
stand in for a gate file.

Overview and risk accept recorded monthly spend scenarios `0`, `1000`, and
`2000` (exact strings). An omitted spend leaves runway absent. Other spends
throw `UNAVAILABLE`; tests can add projections through `spendScenarios`.
No money is converted to a number, and this layer implements no risk arithmetic.

Run `npm -w @opensquadron/web test` and `npm run typecheck`. Provider tests
validate all results with contract schemas and preserve all eight proposals.
React tests bundle an in-memory browser driver and run in Chromium with network
requests blocked, exercising every hook, loading, error, disabled, selection,
source isolation and cancellation. No server or network port is used.
