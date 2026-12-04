# WEB-02a handoff

Primary deliverable: all contract data hooks with a typed, replaceable read
provider and offline contract-fixture implementation. Secondary deliverable:
provider integration guidance and reproducible offline acceptance evidence.

Dependencies: F-02 contracts and WEB-01 query cache are present. No lease,
network service, key or paid API is required. No processes remain after checks.

Acceptance commands: `npm -w @opensquadron/web test -- --test-reporter=tap`
and root `npm run typecheck`. The receipt in `proof/acceptance.json` pins the
checked inputs, command exits, counts and log hashes.

Next executable step belongs to WEB-02b: implement `DataProvider.read` for live
sources and run the same hook contract against it. Its app integration must
mount `DataProviderRoot` under the existing `DataCache` with one stable provider
per endpoint/network/identity scope. `apps/web/src/app/App.tsx` belongs to
WEB-01 and was left untouched; request that wiring from its owner or an
authorised integration task.

No changes requested to contracts, manifests, lockfile or shared packages.
Fixed spend projections are documented in README.md; exact arithmetic belongs
to the risk package. Read results must never unlock signing confirmation.
