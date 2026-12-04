# F-06b

Primary deliverable: three mainnet squadrons and their verified creation/funding
receipts in `proof/rig.json`. Dependencies: F-01 SDK pins, F-06a public member
addresses, O-02 funded rig, and the L-11b rehearsal ledger. The shared resource
is the rig balance; this task accounts only its own finalized transaction debits
and reserves at most 0.72 SOL and 25 USDC. No VM lease is used.

Secondary deliverable: offline LiteSVM tests, operator instructions, scoped
ownership/secret checks, and hashed verification receipts.

All eleven mainnet transactions finalized. Readback through both endpoints
passed. Spending: 639503560 lamports and 25000000 raw USDC units; rig balances
at completion: 360496440 lamports and 25000000 raw USDC units. Rehearsal vault:
500000000 lamports and 25000000 raw USDC units. R1/R2 have empty USDC accounts.
Voter floats are 80000000 and 40000000 lamports; test-agent float 10000000.
The rehearsal-agent float remains the later R-16 vault proposal.

The first final inventory read encountered PublicNode's HTTP 403 refusal for
more than ten accounts. Frozen control reads passed at one and three accounts
and reproduced the explicit ten-account limit at eleven. Final inventory now
uses batches of ten; the resumed run passed without a new transaction.
The initial secret-scan failure was the public ProgramConfig reserved byte
array in inspection output. Inspection now records only relevant public fields;
the final secret scan passes. Initial failure receipts are retained.

Offline LiteSVM tests, workspace tests, root typecheck, scoped ownership and
secret checks pass. Readback uses public keys only. Policy values from the ledger
are recorded in proof; no application policy storage has been configured here.

Proof: `proof/rig.json`, SHA-256
`2256012c75614ff01b4fb1a00b80888fde657bbc0aa71b28a0e0655c909c98f8`.
Readback receipt: `evidence/readback.json`, SHA-256
`2763ddb00d8a3d612d943b0f98f69288337e2508895f76f6cd04669df3004261`.

Acceptance passed: `npm run verify -- --rpc https://solana-rpc.publicnode.com
--receipt tools/rig/squadrons/evidence/verification.json`. Final acceptance and
command receipts live in `evidence/`. No pending send or
VM lease remains. Never remove the state or rebuild a pending transfer. The
next operator can run `main.mjs --verify` through `run.py` to recheck current
settings, before later tasks change membership or use vault balances. No push.
