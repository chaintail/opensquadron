# VEN-06 handoff

Primary deliverable: the venue registry consumes live gate evidence and combines
it with adapter status. Secondary deliverable: the offline conformance suite covers
fake synchronous and keeper adapters, and proves rejection of invalid behavior.

Dependencies: frozen F-02 contracts are available. Complete sibling `PerpsVenue`
exports and live G-J1, G-P1 and G-X1b records are integration dependencies. See
`CHANGE-REQUEST.md` for the required producer fields. No shared lease is needed.

No background service, network transaction or shared resource was started. Jobs
run through `scripts/guards/run-job`; logs and SHA-256 receipts are in `proof/`
under this package. The evidence manifest pins the tested implementation files
and successful receipts. Read a failed job's first error only.

Acceptance: 44/44 tests pass with `npm -w @opensquadron/venues test`, root
`npm run typecheck` passes, and the package bundles for browsers. Ownership,
frozen-file, boundary and secret checks pass. The combined guard fails on three
pre-existing CoinGecko copy findings, reproduced against the unchanged base;
the market-owner change request names the files. `tools/evidence.mjs` checks the
pinned file and log hashes without printing their contents.

Next executable step after merge: have the integration owner supply complete
adapters and a gate reader when assembling the browser/server data providers.
Live trading remains disabled until the gate owners deliver passing live records
and the adapters report a healthy close path and any required onboarding.
