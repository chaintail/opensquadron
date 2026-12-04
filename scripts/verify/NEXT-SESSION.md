# QA-10 handoff

Primary deliverable: the offline and read-only chain verifier is implemented.
The remaining dependency is F-01 adding `"verify": "node scripts/verify.mjs"`
to the root `package.json`. QA-10 has no ownership there and did not edit it.
`npm run verify -- --offline` currently exits 1 with `Missing script: "verify"`.
The exact acceptance remains FAIL until this change request lands.

Secondary deliverable: verifier regression tests, proof annotation instructions
and hashed validation receipts. Direct offline execution passes workspace
tests, root typecheck, vector hashes and proof/gate JSON validation. A public
read-only run accepted a finalized failed Squads transaction with its exact RPC
error and required signer/program, and rejected a deliberately absent signature.
No transaction was submitted, key loaded, paid service used or port opened.

The five F-08 guard categories are absent in this checkout and explicitly
skipped; their checks will run automatically when scripts arrive. Gate result
schemas are heterogeneous: their structural validation is not a release pass.
No lease, shared resource or live process is held by QA-10.

Next executable step: run the implementation commit in a fresh clone with
`npm ci` and `node scripts/verify.mjs --offline`, record the results under
`scripts/verify/evidence/`, and commit those receipts. After F-01 merges the
manifest change, rerun `npm run verify -- --offline` in a fresh clone; no code
change in this task is needed for that entry point.
