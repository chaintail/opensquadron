# Web data

Import hooks and `DataProviderRoot` from `src/data/api/index.ts`. All 18 names,
parameters and payloads come from `@opensquadron/contracts` `DataHooks`.
Each hook returns a TanStack `UseQueryResult`: check `isPending`, `isError`,
and `isSuccess` before reading `data`. An optional second argument,
`{ enabled: false }`, waits for a selection or a dependent read.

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
shell owns freshness and retry settings; the hooks inherit those settings.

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
