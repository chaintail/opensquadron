# VEN-01 handoff

Primary: Jupiter's read methods, six custody pins, recorded vault Position decoding, protocol equations and offline acceptance are implemented. Secondary: browser execution proof, reproducible chain capture, reference-equation regeneration and integration notes are delivered in this area.

No VM lease, shared CI slot, funded key or API key is used. No live process is required. There is no transaction submission path in these read methods or capture tools.

Integration dependencies: VEN-02 composes the four methods returned by `createJupiterReader()` with its write methods; the venue registry owns live gate policy. G-J1 must settle keeper execution and minimum collateral. The three historical vault Position accounts are closed at capture time. No new open-position or keeper-fill claim is made.

Cross-owner requests are listed in README.md: RISK-01 helpers and frozen manifest dependency, an unknown-minimum representation, and side/collateral-aware market metadata. No file outside VEN-01 ownership was changed.

Next executable step after integration: run `npm -w @opensquadron/venue-jupiter test`, `npm run typecheck`, and `node packages/venue-jupiter/src/read/tools/browser-proof.mjs`; compare the owned proof receipt's input hashes before reusing evidence. Refresh chain bytes only when new state is needed. No job is waiting on a lease or user input.
