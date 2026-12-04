# Config proposals

`createSquadsConfigBuilders` is exported through `@opensquadron/squads`. It
implements the contracts' `createConfigProposal`, `vote` and `execute` methods.
It creates unsigned `PreparedTx` values; it never holds a signer or sends a
transaction. Signing and hold-to-confirm remain the caller's responsibility.

The pinned Squads/Beet dependency requires Buffer in the host. Browser polyfill
configuration and browser execution need the web integration change described
in CHANGE-REQUESTS.md; this package's offline acceptance runs under Node 24.

```ts
import { SolanaRpc } from '@opensquadron/solana';
import { createSquadsConfigBuilders } from '@opensquadron/squads';

const signingRpc = new SolanaRpc([primaryEndpoint, independentEndpoint]);
const builders = createSquadsConfigBuilders(signingRpc, [
  new SolanaRpc([primaryEndpoint]),
  new SolanaRpc([independentEndpoint]),
]);

const prepared = await builders.createConfigProposal({
  multisig, creator,
  actions: [{ op: 'removeMember', oldMember: departingMember }],
  alsoApprove: true,
});
```

Each discovery reader must be pinned to its single endpoint, without failover.
The pair must match the endpoints of the signing RPC's verified read. Distinct
paths on the same host do not establish independence. Discovery readers are
required whenever a proposal removes a member, both at creation and execution;
other config actions can use `createSquadsConfigBuilders(signingRpc)`.

All seven config actions use the frozen `ConfigAction` contract. Permissions
map to Initiate/Vote/Execute bits 1/2/4. `SOL` maps to the Squads native mint
sentinel. Spending amounts stay exact through the u64 SDK boundary, including
18446744073709551615. All four spending periods and nullable rent collectors
are supported. A permissions change can remove then add the same member in
one proposal, with the program checking the final membership invariant.

Creation returns `config_transaction_create`, `proposal_create` and optionally
`proposal_approve` in one transaction. It retries a verified index collision
at most three times, deriving fresh transaction and proposal addresses. An
oversized transaction fails before signing; cleanup is never split across
proposals. Autonomous multisigs are required; a config authority must be absent.

## Removing a member

Spending-limit membership is independent of multisig membership. Before building
a removal, both pinned readers enumerate every spending-limit account for the
multisig at or after the verified multisig slot. Their sorted account sets and
account contents must agree. Each discovered account is also read through
`readVerified`, with its receipt, owner, discriminator, PDA, multisig and slot
checked. Query failures, duplicate accounts and endpoint differences stop the
operation. An empty result is accepted only when both readers return it.

The builder applies the requested allowance additions and removals to that
verified set. Every surviving allowance naming any removed key gets a
`RemoveSpendingLimit` appended to the same config transaction. Explicit removals
are preserved without duplication. Shared allowances naming the departing key
are removed in full; unrelated allowances remain. Removing then re-adding a key
also cleans its allowances. Callers must decode and review the complete returned
action list, including the appended removals, before unlocking confirmation.

Execution repeats discovery. If another config proposal has added an allowance
that the stored removal would leave behind, execution stops and requires a new
proposal. It never changes actions already approved. Reads and signing cannot
provide a lock on later chain changes: an allowance introduced after the final
checks remains a chain race, since the Squads program itself does not enforce
this cleanup rule.

## Execution and verification

Execution verifies Multisig, Proposal and ConfigTransaction account bytes through
the caller's independent endpoints and checks their identities. It supplies the
executor as rent payer, the system program and the derived writable spending
accounts. A successful execute simulation gates the result and sets a compute
budget from measured consumption. The program enforces approval threshold,
Execute permission, the existing time lock and final configuration invariants.
Stale config proposals are refused even when approved. Config execution accepts
no outer prelude. At time lock zero, an approve vote can execute atomically;
vault votes and execution continue through the existing write builders.

The focused test command is:

```sh
node --test packages/squads/src/config/config.test.ts
```

The acceptance tests execute the pinned Squads binary inside the testkit and
assert chain snapshots for every action and atomic allowance cleanup. They also
cover exact amounts, two voters, time locks, permission failures, stale proposals,
index collisions and discovery disagreement. Tests open no port and use no
network or paid API. Browser execution, live leader acceptance and wallet signing
are unchecked. The browser dependency requirement is recorded separately.
Final command receipts and hashes are recorded in `proof/verification.json`.
