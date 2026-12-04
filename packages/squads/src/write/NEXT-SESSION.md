# SQ-02 handoff

Primary deliverable: proposal, vote and execute builders under the frozen
`SquadsBuilders` method signatures. Secondary deliverable: adapter and sequence
integration guidance in `README.md`, plus hashed verification receipts in
`proof/`. Dependencies are the merged F-02 contracts, F-03 independent vectors,
and F-07 pinned LiteSVM runtime. No shared VM lease, port, public RPC, API key,
or funding is needed for the offline acceptance.

Implementation, the 17-case lifecycle suite, and root typecheck pass. Final
verification is recorded in `proof/acceptance.json` with hashed logs and source
inputs. No live processes or external state need cleanup. The final commit is
on `task/SQ-02` with the `SQ-02: ` prefix; the task brief prohibits remote
operations and push. Next executable step for integration is to review that
commit and run the receipt's recorded commands after composing downstream code.

For downstream work, compose the factory result with builders from other areas.
Venue integrations with transaction-derived accounts pass `rebuildPlan` so
collision retries reconstruct every dependent address. Buffer submissions must
confirm each step and verify blockhash validity; interrupted buffers belong to
their creator, who can close them through the existing SDK. The one dependency
change request is to declare the already-pinned `buffer: "6.0.3"` directly in the
frozen Squads manifest and its lockfile workspace entry. See `README.md` for the
exact request. No frozen TypeScript contract changes or live checks are required.
