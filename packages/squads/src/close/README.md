# Proposal rent reclamation

`createSquadsCloseBuilders(rpc).close({ multisig, index, payer })` implements
`SquadsBuilders.close` and returns an unsigned `PreparedTx`. Import the factory
from `@opensquadron/squads`. Supply the device's two-endpoint `Rpc`; preparation
never signs or sends a transaction.

The builder verifies the multisig, canonical transaction and proposal in one
read, checks the account envelopes and identities, selects the pinned SDK's
vault or config close instruction, and simulates the complete outer transaction.
The rent destination comes exclusively from the verified multisig's
`rentCollector`. The payer supplies the network fee and need not be a member.
Rent reclamation requires a configured collector; a missing collector must first
be changed through governance.

| Proposal state | Vault transaction | Config transaction |
| --- | --- | --- |
| Executed, Rejected, Cancelled | Close | Close |
| Draft, Active | Close once stale | Close once stale |
| Approved | Retain, including when stale | Close once stale |
| Executing | Retain | Retain |
| No proposal | Close once stale | Close once stale |

Stale means `index <= staleTransactionIndex`. An approved vault transaction can
still execute after a membership change. Cancel it through the normal quorum
before reclaiming its rent. The close contract covers vault and config accounts;
batches and transaction buffers use separate instructions.

The rules above were checked against Squads v4 source at `3a39735d`,
`programs/squads_multisig_program/src/instructions/transaction_accounts_close.rs`,
and exercised against the testkit's recorded mainnet program in LiteSVM 1.6.3.
The test matrix creates every reachable state through actual local Squads
instructions, including a governance change to advance the stale index. Its
negative cases also check the program's `InvalidProposalStatus` refusal.

The acceptance creates a multisig, sets its collector to vault 0 through a config
proposal, creates and executes a transfer proposal, then submits the close from
an unrelated fee payer. Both proposal accounts disappear and the vault receives
exactly the sum of their pre-close lamport balances. All balance assertions use
`bigint`. Additional cases exercise the same accounting for every closable state,
verify the instruction's accounts and bytes against the SDK, retain executable
approved vaults, and reject malformed signing reads and failed simulations.

Run from the repository root with Node 24 after `npm ci`:

```sh
node packages/squads/src/close/proof/run.mjs acceptance-final node --test --test-reporter=tap packages/squads/src/close/close.test.ts
node packages/squads/src/close/proof/run.mjs workspace-tests npm -w @opensquadron/squads test
node packages/squads/src/close/proof/run.mjs typecheck-final npm run typecheck
node packages/squads/src/close/proof/run.mjs guards node scripts/guards/all --task SQ-07
```

Each command writes a log and a hashed receipt under `proof/`, then prints one
summary line. Logs normalize trailing blank lines, with the original byte hash
retained in the receipt. `acceptance-final.json` is the acceptance result. The initial
`acceptance.json` records a test setup failure: LiteSVM refused an invalid
executable account before the builder ran. The unchanged read suite passed as a
control (`control.json`), and that invalid envelope is now injected at the RPC
boundary. The initial typecheck exposed two test-only codec inputs using bigint
where the SDK's declared Borsh argument accepts a number; the small test indexes
now use that declared representation. Production indexes remain exact strings
and bigint.

`proof/verification.json` pins the affected sources, dependency inputs, program,
snapshot and receipts. Recompute and compare its hashes without printing logs:

```sh
node packages/squads/src/close/proof/evidence.mjs verify
```

No network transaction, RPC connection, paid API or device is involved. This is
local program execution evidence, with no claim of live network confirmation.
