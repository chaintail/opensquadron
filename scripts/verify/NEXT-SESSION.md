# FIX-GUARDS verifier handoff

The verifier now passes --whole-tree to check-ownership, independent of task id or branch inference. Other guard arguments and per-task guard invocation retain their prior behavior. Runner discovery tests verify the ownership argument.

Primary dependency: 44 pre-existing scaffold paths have no owner in OWNERS.md. The strict whole-tree guard correctly rejects them. npm run verify -- --offline passes 9 of 10 checks; ownership is the only failure. Updating the task graph and regenerating OWNERS.md requires a scope expansion beyond the brief, which is pending with the user. Do not hide these files or weaken coverage.

Secondary deliverable: verifier docs and guard regressions are complete. 59 of 59 verifier/guard tests pass, including 43 guard tests. Workspace tests and root typecheck also pass. The rebuilt web output passes the source-map-aware release text gate. No chain call, transaction, shared lease or port was used; no process is running.

Evidence: scripts/guards/evidence/fix-guards.json, SHA-256 1ccab560c6b9000228ae246c21fa4ecd9336df56622dadabac3d997fe4331941. See scripts/guards/NEXT-SESSION.md for the exact proposed ownership amendment, source graph path and next executable step. No remote or push is authorized.
