# SQ-01 handoff

Primary deliverable: Squads PDA derivation, account decoding, snapshots with spending limits, verified proposal reads and status logic. Secondary deliverable: offline vector and security regression tests, a keyless mainnet smoke script and pinned evidence. Both are implemented within the SQ-01 ownership boundary.

Dependencies used: F-02 frozen contract types and schemas; F-03 account and PDA vectors; the installed Squads SDK 2.1.4. The production `Rpc` is a SOL-01 dependency; tests use an offline fixture implementation and the smoke script has its own read-only adapter. No shared lease or external service key is required. No live processes or blocked dependencies remain.

Validation commands and source/evidence hashes are recorded in `evidence/validation.json`. The mainnet receipt is `evidence/mainnet.json`; the offline suite replays those account bytes and verifies their hashes. No transactions were sent and no metered API was used.

Next executable step: integration consumers import from `@opensquadron/squads`, supply the production `Rpc`, and populate proposal actions and flags through the decoder and risk packages before presenting a signing summary. Run live proposal and independent-endpoint integration checks when SOL-01 is available. No contract or dependency changes are requested.
