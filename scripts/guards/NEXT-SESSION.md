# F-08 handoff

Primary deliverable: executable repository guards and offline pull request acceptance tests under `scripts/guards/`. Dependency: F-01's Git/task ownership layout. No shared lease or external service is required.

Second deliverable: documented CI inputs and release/history scanning in `README.md`. F-04 owns the fast-gate workflow; invoke the guards with trusted base/head/task/label metadata and pass actual unpacked release output to `text-gate` when checking a release.

Known external blocker: the existing generated `OWNERS.md` assigns both `apps/android/dappstore/**` to A-19 and its `submission/**` subtree to L-05. `check-ownership` correctly reports `OWNERSHIP_OVERLAP` on this checkout. Only the task-graph owner may adjust these globs and regenerate `OWNERS.md`; F-08 cannot edit either source. Do not weaken overlap enforcement to make the baseline green.

The history scan uses exact-file non-secret exceptions for one decoded reserved-byte array and one negative settings URL test; see `secret-allowlist.json`. No fixture directory or test file pattern is exempt.

Next executable step after that change: run the documented `scripts/guards/all` command against the integration branch. No live process, shared lease, transaction or paid API is left running. See `evidence/verification.json` for verification commands and hashed receipts.
