# SQ-07 handoff

- Primary deliverable: `SquadsBuilders.close` for vault and config transactions,
  with collector selection from a verified two-endpoint read and unsigned,
  simulated transaction preparation.
- Secondary deliverable: offline status matrix, collector accounting, refusal
  coverage and durable verification receipts in `proof/`.
- Dependencies: frozen contracts, Squads SDK 2.1.4, existing read/write utilities,
  verified account-read utility and the testkit's pinned mainnet Squads binary.
  No shared lease, device, network service or paid API is needed.
- Focused acceptance: 53/53 tests passed; workspace tests: 229/229 passed; root
  typecheck and all five repository guards passed. The only initial
  runtime failure was an invalid executable-account fixture rejected by LiteSVM;
  an unchanged 85/85 read-test control passed before repairing the fixture.
- Implementation and required verification are complete. Review and commit this
  coherent batch with the `SQ-07: ` prefix; do not push or access a remote.
  Integration can compose `createSquadsCloseBuilders(rpc)` with the other builder
  areas. No process, lease or pending runtime job remains.
- Scope remains `packages/squads/src/close/**`. No contract or dependency change
  is requested. Nothing is blocked on another lane or on the owner.
