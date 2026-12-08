# In-process chain testkit

`@opensquadron/testkit` runs Squads v4 and recorded venue programs inside
LiteSVM 1.6.3. It needs Node 24 and the native LiteSVM package installed by
`npm ci`. It opens no port, creates no RPC connection, sends no transaction to
a cluster, and uses no external API. Generated member and create keys exist
only in the test process.

From the repository root:

```sh
npm -w @opensquadron/testkit test
npm -w @opensquadron/testkit run typecheck
```

The acceptance test executes `multisig_create_v2`, `vault_transaction_create`,
`proposal_create`, `proposal_approve` and `vault_transaction_execute` with the
recorded Squads binary. The Jupiter increase request executes as a depth-2 CPI
under Squads and reaches invoke depth 4 through the ATA program. Assertions
check the vault owner field, the request owner, 10 USDC in the request escrow,
1 USDC remaining in the vault, and zero filled position size. A decrease before
the keeper fill fails with 6015 and rolls back its request creation.

Additional checks cover proposal status changes, a time lock refusal followed
by execution after advancing local time, an Initiate-only member's failed
approval, exact u64 balances, packet size rejection, and Percolator SBPF v3
program loading. Loading Percolator is not a trade or close proof.

## Reuse

Import helpers through `@opensquadron/testkit`:

```ts
import {
  makeSvm, setupMultisig, fundVaultUsdc, createVaultTransaction,
  propose, approve, execute, requireSuccess, advance,
} from '@opensquadron/testkit';

const svm = makeSvm({ snapshot: 'jupiter' });
const squad = setupMultisig(svm, { timeLock: 60 });
const vaultAta = fundVaultUsdc(svm, squad, 11_000_000n);
// Pass the instructions built by the package under test.
const transaction = createVaultTransaction(svm, squad, innerInstructions);
requireSuccess(propose(svm, squad, transaction.idx));
requireSuccess(approve(svm, squad, transaction.idx));
advance(svm, { secs: 60n });
requireSuccess(await execute(svm, squad, { transactionIndex: transaction.idx }));
```

`runVaultTx(svm, squad, instructions, options)` combines these steps and stops
at the first failure. It does not automatically advance past a time lock.
Separate `propose`, `approve`, `execute` and `sendV0` calls return structured
results for expected program refusals, with logs, compute units and invocation
ancestry. `requireSuccess` throws with a small excerpt around the first error.
`setupMultisig` accepts members and a threshold; additional voters need their
own local fee funding before `approve` is called with their keypair.

`nextTxPda` derives the next transaction and its ephemeral signer PDAs before
building an inner message. `createVaultTransaction` accepts `ephemeralSigners`,
`innerAlts` and `memo`. `execute` evaluates `outerPre(svm)` at execution time and
accepts lookup tables and a compute limit. This harness implements inline
transaction creation; oversized messages return a packet error and require the
caller to exercise its own buffer builder. No fallback conceals a failed run.

`makeSvm({ snapshot: 'percolator' })` loads Squads, the Round 4 core and the
matcher with their account snapshot. `getAccount`, `setAccount`, `advance`,
`getClock` and `setClock` permit explicit local state changes for fixture cases.
Caller-supplied snapshots can select their programs explicitly with `programs`.
`shimConnection` implements only the SDK's local account and lookup-table reads.

Lamports, token balances, compute units and raw amounts use `bigint`; snapshot
lamports are decimal strings. The only balance conversion to a JS number is
the checked `AccountInfo.lamports` field required at the web3.js SDK boundary.
Amounts outside that SDK field's safe numeric range are refused there. Native
account storage and SPL token balances retain full u64 precision.

## Recorded inputs

`fixtures/manifest.json` pins SHA-256, byte length, program addresses and deploy
slots for four binaries, plus two account snapshots and the feature map.
Every artifact is verified before use; missing or changed files fail locally.

The Jupiter Perpetuals binary is pinned but not distributed: it is closed source
(see `NOTICE`). `makeSvm()` loads it only when present; the four tests that
execute it skip with a message naming the fetch step. To run them, fetch it from
mainnet with read-only RPC; the script writes the file only if its SHA-256 and
length match the pin:

```sh
npm -w @opensquadron/testkit run fetch-programs            # RPC_URL overrides the public endpoint
npm -w @opensquadron/testkit run fetch-programs -- --from <copy.so>   # install a copy you hold
```

`solana program dump -u m PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu <file>`
produces the same bytes; compare `sha256sum <file>` with the pin. Jupiter has
upgraded the program since the pinned deploy slot 465131236 (mainnet reported
deploy slot 477642367 on 2026-12-08), so a fetch from current state is refused
until the pin and the Jupiter snapshot are recaptured together.
Snapshots preserve public account data and convert the original JSON lamports
to decimal strings without changing account bytes. There is no refresh during
tests. Updating any input requires an explicit new recorded fixture and pin.

The seed is the read-only `opensquadron-spikes/perps-sim/cache` capture. Jupiter
uses slot 477340479; the available Percolator snapshot is the later capture at
slot 477370937, rather than the earlier P0 report's 477340475. Both block times
and account counts are recorded in the manifest. The feature map has 287
known features, of which 31 are disabled. Feature configuration is applied
before builtins and bundled SPL programs are installed. Signature and blockhash
checks remain enabled, as does transaction replay protection.

This proves behavior against the pinned local inputs. Keeper settlement,
current chain deployment state, leader acceptance and device signing remain
unchecked by this package. Its bundled SPL programs come from LiteSVM. See
`NOTICE` for source and binary provenance.
