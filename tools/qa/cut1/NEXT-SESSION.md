# QA-09a handoff

Primary deliverable: `node tools/qa/cut1/run.mjs` verifies the independent fraction oracle and two red/restored security mutations. Dependencies RISK-02, SQ-08 and DEC-01 are present. The only execution resource is this host's offline Node/LiteSVM process; no lease, network port, key service or external API is needed.

Second deliverable: the method, mutation instruments, receipts and CI integration request are documented in `README.md` here. Source changes remain inside `tools/qa/cut1/**`.

The verified corpus has 12,735 zero-drift comparisons after explicit rounding. Both named mutations fail only their intended test and pass after restore. The complete clean suite has 10 tests, and the affected workspaces have 133 tests. Root and local QA typechecks pass. Receipts and SHA-256 pins are under `evidence/`; the runner verifies hashes without requiring transcripts to be read back.

No processes remain active after acceptance. Injected code exists only for a child process; source and harness hashes are compared before and after each restoration. No live-chain or device outcome is established by these checks.

Next executable step for the integration owner: wire `node tools/qa/cut1/run.mjs` and `node node_modules/typescript/bin/tsc -p tools/qa/cut1/tsconfig.json` into the Cut 1 CI gate, with install completed first. That workflow change is outside this task's ownership. No implementation dependency is blocked, and no live check or API credential is required to rerun this task.
