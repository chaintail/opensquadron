# RISK-01 handoff

Primary deliverable: exact decimal arithmetic, balance valuation, NAV and signed net/gross exposure are implemented. The only task dependency, F-02's core contracts, is present and unchanged. This unblocks RISK-02's hedge calculations and RISK-03's treasury calculations.

Second deliverable: the automatic package-wide no-float rule, adversarial rule tests and helper documentation are complete. There is no shared lease, funded key, external API or background process. All validation runs offline.

Verification: `npm ci`, `npm -w @opensquadron/risk test` (15 tests), `npm run typecheck` and the standalone no-float rule passed. `verification.json` records the commands, log hashes and checked input hashes. The rule uses the installed TypeScript 7 API; it does not enter the public package exports.

Next executable step after this branch's commit: integrate RISK-01 and consume its helpers through `@opensquadron/risk`. The task brief explicitly requires no remote and no push. No contract change request or remaining task work is required. Consumers supply verified mint mappings, venue account equity once per account, and current filled position notionals; these accounting requirements are documented in README.md.
