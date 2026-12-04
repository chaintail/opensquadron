# F-07 handoff

Primary deliverable complete: an offline LiteSVM 1.6.3 harness with the mainnet
feature map, four deployed program binaries, two account snapshots and Squads
lifecycle helpers. F-01's pinned dependencies installed successfully. This
unblocks SQ-02, VEN-02 and the local tests needed by DEC-03 and VEN-04.

Secondary deliverable complete: package usage, input provenance and explicit
local-proof limits in README.md and NOTICE. Acceptance evidence lives in
proof/acceptance.json; fixture pins live in fixtures/manifest.json.

The final acceptance command is `npm -w @opensquadron/testkit test`: 8 of 8
tests pass, 0 skipped. The typecheck command is
`npm -w @opensquadron/testkit run typecheck`: pass. Ownership and whitespace
checks pass. No frozen file changed and no contract change request is needed.

Critical path: hand this commit to the integration steward, then consumers can
import `@opensquadron/testkit`. No live process, VM lease, CI lock, port or
external service remains active. There is no blocked F-07 dependency. The next
executable verification, if inputs change, is the acceptance command above.

The final source review checked signature verification, local-only SDK reads,
exact account balances, fail-fast lifecycle steps, program hash verification,
packet rejection before serialization, and the runtime ancestry behind the
depth-4 assertion. Jupiter keeper settlement and Percolator trading remain
separate gate tasks; this package makes no live-chain claim.
