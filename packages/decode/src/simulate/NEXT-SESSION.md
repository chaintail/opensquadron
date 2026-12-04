# DEC-03 handoff

Primary: both simulation scopes, exact balance comparisons, three verdicts and
typed venue errors. Dependencies SOL-01, DEC-01 and F-07 are present. No VM,
lease, shared slot, network service, paid API or funded key is needed.

Secondary: offline runtime acceptance evidence and integration guidance in
README.md. Both deliverables are complete; no live processes remain. Only
`packages/decode/src/simulate/**` changed. No contract changes are required.

Acceptance instrument: the actual mainnet-cloned Squads/Jupiter binaries in
LiteSVM, simulated transaction post-account bytes, explicit clock advancement,
and golden amount expectations. A local test adapter cannot establish public
RPC behavior, CPI-only restrictions from a top-level run, or keeper fills.
The receipt wrapper records commands, counts, source hashes and log hashes in
proof/. `verify-receipts.mjs` checks the pinned final receipts without printing
their logs. The control receipt records diagnosis of a decrease fixture that
initially used the increase-request seed: error 2006. The unchanged F-07 Jupiter
control passed; the corrected decrease fixture now reaches measured 6015.

Next executable step: integrate through the existing decode package exports,
supplying matched message/proposal/table reads and verified token metadata.
Jupiter keeper opens derive funding/escrow bindings from the verified instruction.
Preserve endpoint mismatch as a Stop. The real execute check uses the actual
prepared transaction and current venue prelude. Full signing verification remains
SQ-08's responsibility. G-SIM, G-J1 and cross-family signing-path review/QA-03a
are later gates, not claims made by the offline acceptance here.

Existing global text gate failure: MKT-01's coingecko README.md, index.ts and
smoke.ts contain prohibited copy. Their original HEAD hashes match the working
bytes (proof/text-baseline.json). Change request: MKT-01 repairs those three
files; DEC-03 may not edit them. No additional text violations are accepted by
the receipt verifier.

The task brief requires a local DEC-03 commit, no remote and no push.
