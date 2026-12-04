# QA-09b handoff

Primary deliverable: `node tools/qa/cut2/run.mjs` must kill and restore all three Cut 2 faults. Dependencies INT-02 and MKT-03 are present. The execution resource is this host's offline Node 24 process; no shared lease, port, API credential or chain connection is required.

Second deliverable: a documented mutation method, named instruments, hashed receipts and a CI integration request in this directory. All edits stay inside `tools/qa/cut2/**`.

Verification passes: three of three mutations fail only their named test, then all three tests pass immediately after each restore. The baseline, three restored suites and final clean suite total fifteen passing clean test executions. The affected workspaces pass 143 of 143 tests; root and local QA typechecks and all five repository guards pass. Commands, source pins, named failures and SHA-256 hashes are recorded under `evidence/`; `acceptance.sha256` pins `acceptance.json`.

No live processes remain and no implementation dependency is blocked. All injected child processes finished; source and harness hashes match after restoration. No live API, chain execution or device outcome is established by these checks.

Next executable step for the CI owner: add `node tools/qa/cut2/run.mjs` and `node node_modules/typescript/bin/tsc -p tools/qa/cut2/tsconfig.json` to the Cut 2 gate after installation. That workflow edit is outside this task's ownership. No credential or live check remains necessary for QA-09b acceptance.
