# FIX-GUARDS verifier handoff

The verifier now passes --whole-tree to check-ownership, independent of task id or branch inference. Other guard arguments and per-task guard invocation retain their prior behavior. Runner discovery tests verify the ownership argument.

Primary dependency: 44 pre-existing scaffold paths have no owner in OWNERS.md. The strict whole-tree guard correctly rejects them. npm run verify -- --offline passes 9 of 10 checks; ownership is the only failure. Updating the task graph and regenerating OWNERS.md requires a scope expansion beyond the brief, which is pending with the user. Do not hide these files or weaken coverage.

Secondary deliverable: verifier docs and guard regressions are complete. All 44 guard tests and 16 verifier tests pass (the final 46-test guard/runner run includes the same 2 runner tests). Workspace tests and root typecheck also pass. The rebuilt web output passes the source-map-aware release text gate. No chain call, transaction, shared lease or port was used; no process is running.

Evidence: scripts/guards/evidence/fix-guards.json, SHA-256 a906f6cb3bfcae98fdb2fa756536b16721fd7f12ecb88a303cc0379608b7e916. See scripts/guards/NEXT-SESSION.md for the exact proposed ownership amendment, source graph path and next executable step. No remote or push is authorized.
