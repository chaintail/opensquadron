# FIX-GUARDS handoff

Primary deliverable: the three guard defects are implemented. Provider identifiers use exact path/value exceptions in text-allowlist.json. Ownership supports --whole-tree (automatic on main without a supplied task), and the verifier explicitly selects it. Release scanning attributes generated spans and embedded sources with version-3 source maps; only node_modules sources are excluded. Multiline vendor strings are covered by a real bundled regression.

Validation: All 44 guard tests and 16 verifier tests pass (the final 46-test guard/runner run includes the same 2 runner tests). Workspace tests, typecheck, boundaries, frozen files, secrets, text, vectors and proof checks pass. The web production build and release text gate pass. These are source/build policy checks, not device, gameplay, signing-path or deployment proof.

Blocking dependency: npm run verify -- --offline exits 1 with 9 of 10 checks passing. The ownership check reports exactly 44 pre-existing unowned scaffold files. No ownership exceptions were added. The brief permits edits only in scripts/guards/**, scripts/verify.mjs and scripts/verify/**, so the task graph and OWNERS.md remain unchanged. A scope-expansion question is pending with the user.

Second deliverable: docs, regressions and hashed evidence are complete. Evidence: scripts/guards/evidence/fix-guards.json, SHA-256 a906f6cb3bfcae98fdb2fa756536b16721fd7f12ecb88a303cc0379608b7e916. The receipt lists every unowned path and pinned test/build/verifier logs; scripts compare hashes rather than relying on rereading output.

Next executable step, only after authorization: update F-01 owns in /home/claude/.world/team/director/docs/hackathons/2026-12-opensquadron/plan/tasks.json with the exact 44 scaffold paths, preserving other edits; regenerate OWNERS.md with scripts/owners.mjs. Reviewable candidates are /tmp/fix-guards-receipts/tasks.proposed.json and /tmp/fix-guards-receipts/OWNERS.proposed.md. The proposed ownership table was checked in memory: every inspected path is covered, with no overlaps. Then rerun npm run verify -- --offline and update evidence. If scope remains strict, report the ownership blocker without weakening the guard.

No live process, shared lease, port, external service, transaction or paid API is in use. No remote or push is authorized. Final commits must start FIX-GUARDS: and use the existing host identity and hooks.
