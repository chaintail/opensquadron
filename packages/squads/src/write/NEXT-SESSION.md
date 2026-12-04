# FOLLOWUPS-CORE handoff

Primary complete: in-scope builder changes pass root typecheck, Squads tests
192/192, Solana tests 83/83 and offline verification 10/10 (contract-cr label
supplied only to check-frozen). Local FOLLOWUPS-CORE commit is the handoff.
Secondary complete: owner-specific residual requests are recorded in
[FOLLOWUPS-CORE.md](./FOLLOWUPS-CORE.md) while checks run.

No VM lease or shared build resource was needed. No task jobs remain running.
Only local Node/LiteSVM checks were used. No network transactions, remote changes or push are authorized.

Real dependencies left: contracts (inner message hash, public reviewed-account
hash, independent expiry-height evidence, public fee overrides), server/signing
UIs (proxy upstream and second-provider display), lockfile owner (manifest
metadata). These are outside this task's edit paths. Next executable step after
integration is the contracts batch, then expiry verification and UI wiring.

Historical per-area NEXT-SESSION and proof files describe earlier commits; the
FOLLOWUPS-CORE disposition supersedes their prelude/dependency/compute status.

## Historical FIX-SQUADS handoff

# FIX-SQUADS handoff

Primary: signing-path builder fixes and offline regression proof for HIGH-1,
MEDIUM-1/2/3 and LOW-6/7/10. Secondary: precise contract and registry change
requests and updated adapter guidance. Work is confined to `src/write/`.
No VM lease, network port, real RPC, funding or paid API is required.

The review's F-W-1 through F-W-7 were ported as negative regression cases.
`review-red` records the original failures; its initial legacy-execute fixture
needed proposal creation, corrected and reproduced separately in `execute-red`.
`low10-red` runs the new hash-binding test against the original committed builder,
then restores the fixed source in a finally block. Known-good lifecycle controls
pass. One expanded run had two test-fixture failures (an overbroad balance
assertion edit and a recipient below rent minimum); controls passed, both fixture
causes were corrected, and the Squads suite then passed 127/127. The cause of each red run is recorded in the regression assertions, not
inferred from a process exit. No on-chain transaction was sent.

Builder safety fixes include collision-only rebuilding, exact plan comparison
allowing transaction/ephemeral address rebinding, inner and outer signer checks
(including outer promotion of a nonsigner member), static outer create accounts,
one rent payer, verified status/threshold/time-lock prechecks, and optional direct
vote hash verification. A changed rebuild throws PlanChanged with the new plan
and index; an unreleased time lock throws TimeLockNotReleased with Unix seconds.

Open dependencies: CHANGE-REQUESTS.md CR-1 adds a PreparedTx inner-message hash;
CR-2 types and preserves expectedTransactionHash through schemas/routes; CR-3
adds a registry-owned prelude program allow-list; CR-4 declares the regression
suite's txcheck devDependency. Until CR-3, all nonempty preludes are refused,
including Percolator refreshes. These API/integration findings are not closed by
passing local tests. Frozen files were not modified or locally redefined.

Final validation: root typecheck passed; Squads tests passed 127/127; the offline
verifier passed 10/10 checks with no skips. Ownership was additionally checked
against the SQ-02 write-side globs, matching the FIX-SQUADS brief.

Verification receipts and hashed logs are in `proof/fix-squads/`. The final
acceptance manifest pins changed source/doc hashes and result receipts; verify
with its recorded SHA-256. It excludes itself and later git commit receipts to
avoid a circular hash. No live processes or lease state remain at handoff.

Next executable step: owners review and merge the contract/registry requests,
then populate the new message hash and enable only registry-approved preludes;
rerun root typecheck, Squads tests, and `node scripts/verify.mjs --offline`.
The task brief requires a local commit prefixed FIX-SQUADS and prohibits remote
operations and push. Git identity remains the preconfigured claude-do-box.
