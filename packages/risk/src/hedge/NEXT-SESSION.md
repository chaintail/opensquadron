# RISK-02 handoff

Primary deliverable: hedge sizing, collateral and leverage, liquidation distance, signed carry and linear asset/depeg stress are implemented under this area's ownership. RISK-01 exact arithmetic and the frozen contracts are the only dependencies. Public exports already flow through the risk package index. This unblocks planner and risk-screen consumers without changing contracts or manifests.

Second deliverable: consumer accounting/rounding documentation and offline acceptance evidence are complete. Tests include an independent BigInt fraction oracle and 2,816 fully hedged scenarios across 256 generated portfolios. All 48 risk tests pass, including the package-wide no-float rule; the root typecheck passes. `verification.json` pins commands, counts, logs and immutable checked inputs.

There is no lease, live process, external API, funded key or blocked implementation dependency. No transaction was sent. No code or runtime test remains for this task. Gemini formula review before merge/tag and QA-09a's later independent adversarial checks are separate plan gates; neither is claimed here.

Repository guard finding: the full guard command reports three pre-existing text findings in `packages/market/src/coingecko/{README.md,index.ts,smoke.ts}`. The unchanged-main control has the same three findings, caused by the provider's plan identifiers. No RISK-02 file is flagged. Request the guard owner to distinguish provider protocol literals from product copy; this task cannot edit those paths.

Next executable step: integrate the task commit locally after the plan's formula review, then consume the documented helpers through `@opensquadron/risk`. The brief requires no remote and no push. There are no contract change requests. Consumers must quote before submitting, apply their freshness policy, supply current filled exposure and account equity once, and treat large-move stress as a first-order projection.
