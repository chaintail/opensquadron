# QA-09c handoff

Primary deliverable: `node tools/qa/cut3/run.mjs` proves three red/restored mutations for orphaned spending limits, the policy runway boundary and the agent pool-impact cap. Dependencies POL-01, AGT-01 and SQ-03 are present. The only execution resource is this host's offline Node/LiteSVM process; no lease, port or external service is needed.

Second deliverable: `README.md` documents the mutation instruments, exact comparison cases, receipt verification and CI integration request. All task changes stay within `tools/qa/cut3/**`.

Acceptance checks original/transformed source hashes, exact named assertion failures, fault observations, immediate unchanged controls and a final clean suite. The four-test clean suite also checks the late-allowance execute refusal. The independent runway oracle exercises ten cases; the pool oracle exercises eight caps, including zero and exact equality. Receipts under `evidence/` distinguish local account execution, exact arithmetic checks and workspace regressions.

Verified result: 3/3 mutations killed and restored; 428/428 affected workspace tests pass. Root typecheck, local QA typecheck, repository guards and receipt integrity pass. `evidence/acceptance.json` is pinned by SHA-256 `b1c59e7501fa2d475969ac5ce8bcd085ad64cea49c9ecd80b9240c4df45e8f56`.

Cleanup: child processes are synchronous and terminated before acceptance returns; injections never reach disk. No background process or resource lease is retained. This evidence does not establish live-chain or device results.

Next executable step for the integration owner: wire the acceptance command and `node node_modules/typescript/bin/tsc -p tools/qa/cut3/tsconfig.json` into the Cut 3 CI gate. That change needs paths outside this task's ownership. No live check, API credential or implementation dependency blocks a rerun.
