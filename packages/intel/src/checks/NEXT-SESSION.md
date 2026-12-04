# INT-01 handoff

Primary deliverable: nine deterministic proposal checks and a whole-proposal runner,
exported through the existing intel entry point. Secondary deliverable: consumer
input requirements and fixture coverage for every applicable verdict.

Critical path: SRV-09 and WEB-16 can consume `checkProposal` after this task merges.
Dependencies: frozen F-02 contracts; caller-supplied dual-endpoint read result,
locally decoded actions, member snapshot, history and risk-calculated treasury
percentage. No shared lease, service port, paid API or chain transaction is needed.

Live processes: none after verification. The complete repository guard remains red
on three existing text violations in packages/market/src/coingecko/{README.md,
index.ts,smoke.ts}. The unchanged-HEAD control reports identical failures; those
files are outside INT-01 ownership. Request the market owner to correct the copy.
Next executable step: integrate this branch; downstream consumers should follow
README.md input preparation and preserve the non-acknowledgeable endpoint Stop.

Validation receipts are recorded in verification.json. Fixture and type checks
prove local behavior only; they do not establish runtime signing or chain settlement.
