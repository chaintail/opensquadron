# Rig squadrons

Run from the repository root on Node 24 after `npm ci`:

```sh
python3 tools/rig/squadrons/run.py tests node --test tools/rig/squadrons/rig.test.mjs
python3 tools/rig/squadrons/run.py inspect node tools/rig/squadrons/main.mjs --inspect
python3 tools/rig/squadrons/run.py create node tools/rig/squadrons/main.mjs --create
python3 tools/rig/squadrons/run.py readback node tools/rig/squadrons/main.mjs --verify
npm run verify
```

`--create` sends real mainnet transactions. It loads the rig signer directly
from its authorized host secret file. Member addresses come from
`proof/rig-keys.json`; no other member secret is loaded. Three domain-separated
create signers are derived in memory, so reruns retain the same multisig PDAs
without storing additional keys. Every multisig is autonomous, with rent
collector vault 0. R1 and R2 use the rig voter, threshold 1 and no time lock.
The rehearsal has two voters, threshold 2 and a 60 second time lock. Both agent
members have only Initiate permission.

Both keyless public RPCs must agree on account bytes before decisions. All
three membership/settings checks pass before token accounts or transfers are
funded. The transaction is simulated with signature verification immediately
before submission, then finalized through both endpoints. Priority fee is zero.
Spending reservations include transfers, rent, current Squads creation fees and
base fees. Actual spending is accumulated from this task's finalized transaction
metadata, so concurrent rig activity is excluded. Caps are 720000000 lamports
and 25000000 raw USDC units.

`state.json` is atomically replaced and synced before sending and after every
finalized step; `journal.ndjson` appends finalized receipts. A pending wire is
public signed transaction data, never key material. On interruption the next
run reconciles the stored signature and never creates a replacement transfer.
An unfinalized or expired pending send stops for diagnosis; it cannot trigger
a second transfer. A local process lock prevents concurrent invocation.

The ledger funds the rehearsal vault with 500000000 lamports and 25000000 raw
USDC units, voter 1 with 80000000 lamports, voter 2 with 40000000 lamports, and
the test agent with the combined R2/test-agent allowance of 10000000 lamports.
R1 and R2 USDC accounts start empty. The rehearsal agent float is a later vault
proposal in ledger row R-16. Policy values are recorded alongside the chain
evidence; this task does not write application policy storage.

`--verify` checks current accounts, members, permissions and finality on both
endpoints. `npm run verify` independently verifies annotated transaction
evidence, including the creation signatures, through its selected read-only
RPC. Account settings require the separate readback command. Offline tests use
the repository's pinned mainnet programs in LiteSVM; they spend no live funds.

Each wrapper run prints one summary with its receipt path and SHA-256.
