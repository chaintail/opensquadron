# FIX-RPC handoff

Primary deliverable: signing-path RPC hardening, complete within this package's
scope. Secondary deliverable: regression evidence and owner change requests,
complete. Branch: `task/FIX-RPC`. Only `packages/solana` changed. No remote, push,
real transaction submission, paid API, funded key, VM or shared lease is used.
No background process or lease remains owned by this lane.

Required gates passed before commit:
- `npm ci` exited 0.
- `npm -w @opensquadron/solana test`: 83/83, zero failures.
- `npm run typecheck`: all workspaces exited 0.
- `node scripts/verify.mjs --offline`: 10/10 checks, zero skipped.
- Browser bundle: built with esbuild for browser ESM; compile evidence only.

The 34 review/edge-case tests include 27 cases that fail against the unchanged
original RPC implementation and seven controls that already pass. The original
package test file passes 48/48 against that implementation. The final package
suite includes those regressions and all existing tests. All requests use Fetch
fixtures; this is not a live RPC or transaction-landing proof.

Final receipts are `proof/fix-rpc-*.json`; `proof/fix-rpc-inventory.json` pins
receipt/log hashes, offline-verifier logs and the browser output. Run
`node packages/solana/proof/fix-rpc-verify.mjs` from the repository root to compare
current source, suffix data, dependencies, logs and outputs. The original
SOL-01 receipts remain historical evidence for their earlier inputs.

Open dependencies are precise owner changes in `CHANGE-REQUESTS.md`:
1. Contracts: both verified slots and agreed commitment, plus tagged-hash wording
   (LOW-1/LOW-4). The package checks both slots internally but the frozen shape
   only exposes the first.
2. Server and signing UIs: forbid the default upstream/public-provider collision
   and show the actual second provider (MEDIUM-4). Domain separation does not
   establish upstream independence behind unrelated proxies.
3. Squads write/contracts: purpose-specific compute floors and independent
   block-height/expiry validation (LOW-8).
4. Squads write/contracts: bounded compute-unit price and conditional heap
   (LOW-9).

These dependencies do not block the local RPC fixes, but the corresponding
review findings are not claimed fully closed. Next executable step: owner
integration of this commit and the listed changes, then the signing-path review
by the named merge-stage reviewers. No independent review is claimed here.
