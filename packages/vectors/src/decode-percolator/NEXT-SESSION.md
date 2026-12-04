# F-12 handoff

Primary deliverable: independent Percolator decode corpus for ops 5, 6, 7,
10, 11, 19 and 23. Its only task dependency is F-02's frozen contract; that
dependency is present. All 28 cases, pinned vendored CLI oracle, offline
generator and five focused tests are implemented.

Secondary deliverable: consumer guidance, provenance, reproducible evidence
and scoped integration requests. This is complete. No VM lease, CI lock,
network port, key, live API, funding or external generation window is required.
No background job or shared resource is held.

The first generation run found that source extraction omitted the opcode
constant block. An unchanged Jupiter generator control passed, isolating it
to the new vendoring step. The extraction was repaired and every retained
source paragraph compared verbatim with the pinned CLI. Initial failure and
control receipts are retained; generation and byte-stable regeneration pass.

Acceptance passed: `npm -w @opensquadron/vectors test` (27/27 tests, including
all five Percolator tests and 28 vector cases), and root `npm run typecheck`.
Ownership, boundaries, secret scan and frozen-output guard (with `contract-cr`)
pass. `proof/verification.json` pins the evidence and source hashes.

The existing venue decoder matches 22/28 vectors. The six failures are named
in CHANGE-REQUEST.md and recorded as actual/expected pairs. These are consumer
gaps, not a passing claim for its runtime behavior. NETTED/RefreshLeg/basket and
unbounded/at-mark inputs remain raw under the frozen action contract.

Next executable step: integrate the local F-12 commit with `contract-cr` and
route the six decoder cases to the Percolator owner. No implementation remains
in this task. The brief prohibits adding a remote or pushing from this worktree.
