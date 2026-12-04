# Cut 3 mutation acceptance

Run from the repository root with Node 24 after `npm ci`:

```sh
node tools/qa/cut3/run.mjs
scripts/guards/run-job tools/qa/cut3/evidence/qa-typecheck -- node node_modules/typescript/bin/tsc -p tools/qa/cut3/tsconfig.json
scripts/guards/run-job tools/qa/cut3/evidence/workspace-tests -- npm test -w @opensquadron/policy -w @opensquadron/agent -w @opensquadron/squads
scripts/guards/run-job tools/qa/cut3/evidence/typecheck -- npm run typecheck
scripts/guards/run-job tools/qa/cut3/evidence/integrity -- node tools/qa/cut3/verify.mjs
```

The runner prints one summary line and exits zero only when all three mutations turn their named test red and each test passes immediately after restoration. It first runs all four tests on unchanged code, then each red/control pair, then all four tests again. A red run must have exactly one failing test, the expected assertion marker, the observed fault, and one verified source transformation. An import error, timeout, skipped test, unused injection or surviving mutant fails acceptance.

| Mutation | Planted fault | Named test and independent instrument |
| --- | --- | --- |
| `orphaned-spending-limit` | Disable detection of allowances naming a removed member in Squads config actions | `orphaned spending limit: member removal revokes every naming allowance`; execute the public config builders against the testkit's pinned Squads binary in LiteSVM, then read membership and allowance accounts. Both sole and shared allowances must be gone, and an unrelated allowance must survive. The mutant removes membership but leaves both naming allowances alive. |
| `policy-rule-boundary` | Change the runway minimum comparison from strictly below to below or equal | `policy rule boundary: exact runway floor passes and any deficit breaches`; compare the public evaluator with scaled-BigInt fractions at, just below and just above the floor, including monthly spend above JavaScript's safe integer range. Ten cases, with differences down to 18 decimal places. |
| `pool-impact-cap` | Replace the signed policy cap with 10,000 bps in the agent sizer | `pool-impact cap: each raw tranche stays within the signed policy cap`; feed fixed CoinGecko readings through public assessment and runway sizing. Check actual raw sell amounts with `10000 * sale <= cap * (reserve + sale)`, independently of the production impact helper. Eight caps cover zero, one bps, binding caps, exact equality at 5,000 bps and a nonbinding cap. |

The fourth test, `orphaned spending limit: execute refuses an allowance added after review`, verifies that execution stops when a fresh allowance would survive an already reviewed removal proposal.

Injection uses Node's synchronous module-load hook in a disposable child process. It never rewrites a production file. Each target anchor must occur exactly once; receipts pin the original and transformed SHA-256. A fresh child without the hook is the restoration control. Source, test and harness hashes must match before acceptance can pass. Input pins cover the exercised source areas, workspace exports, lockfile, contract inputs, and local chain binary/state. The signing pair here consists of two deterministic local readers; this test does not establish independence of hosted RPC services.

All chain operations stay inside LiteSVM. Its RPC `send` method refuses network submission. No live endpoint, API key, funded key, paid API, network port or shared machine lease is required. Policy signature validation is outside these evaluator/sizer checks; their policy bodies come from contract fixtures. These results establish offline mutation sensitivity and local account behavior, without a mainnet or device claim. Live permission proofs remain G-AG1 and QA-07's responsibility.

`evidence/acceptance.json` records the named failures, restoration outcomes, observations, source pins, source HEAD, log hashes and cleanup. `evidence/acceptance.sha256` pins that receipt. `verify.mjs` compares hashes programmatically; logs need inspection only on failure. The runner's source HEAD is the parent commit at execution; its harness hashes pin the new files before their commit. Reruns overwrite only this task's declared evidence outputs.

Change request for the integration owner: add `node tools/qa/cut3/run.mjs` and the local QA typecheck to the Cut 3 CI gate after dependency installation. Root workspace test discovery does not include `tools/qa/cut3`, and workflow/manifests are outside QA-09c ownership.
