# Android approver transactions

`VoteBuilder` builds approve, reject and cancel-v2 instructions and unsigned legacy
transactions. Memo encoding distinguishes null, empty and UTF-8 strings. It derives
the proposal PDA from the exact decimal transaction index. It never combines a
vote with execute.

`ExecuteBuilder` builds vault execute instructions and unsigned v0 transactions.
It reads the stored Borsh VaultTransaction bytes, checks the discriminator,
multisig, index and PDA bumps, and resolves locally supplied lookup addresses.
Remaining accounts follow the SDK order: table accounts, static message accounts,
then each table's writable and readonly accounts. Vault and ephemeral PDAs lose
their outer signer bit; other signers retain it. The phone transaction builder
refuses an additional external signer.

Supply account bytes and lookup tables only after the device has compared the
two independent RPC reads byte for byte, checked the account owners and table
authority, and decoded the actions for display. This pure builder has no network
access and does not establish those checks. The signing flow must enforce
approval, the time lock, hold-to-confirm, and a successful real execute simulation.
The small private Borsh reader is an execute-account resolver, not the display
decoder or a replacement for the generated contract models.

`SolanaWire` provides native wire primitives rather than product/API model copies.
It merges privileges, keeps invoked programs and signers in the static account
keys, resolves v0 table references, and writes compact-u16 lengths and zeroed
64-byte signature slots. Legacy account ordering follows web3.js English
collation; v0 ordering preserves first appearance within each privilege group.
Wire payloads exceeding 1,232 bytes and more than 256 referenced accounts fail.

`ComputeBudget` supports a simulated compute limit, a heap frame, and an exact
decimal u64 price in micro-lamports. Execute orders these first, then the locally
constructed venue prelude, then the one Squads execute. A prelude cannot introduce
another Squads or compute-budget instruction. The caller supplies any extra
verified lookup tables needed by its venue prelude.

The existing chaincore Gradle source sets and hosted CI workflow discover all
three owned areas. No Gradle, workflow, dependency or frozen-file change is needed.

## Verification

No Kotlin code has been compiled or executed on this host. The local command is
source/input evidence only:

```sh
scripts/guards/run-job apps/android/chaincore/tx/wire/evidence/source-preflight -- python3 apps/android/chaincore/tx/wire/verify-source.py
```

It checks source registration, packages, JVM-only imports, vector paths, the
committed oracle hashes, instruction discriminators and transaction framing.
`evidence/source-inputs.json` pins the inspected inputs. It does not assert native
output equality or constitute gate G-K1.

On CI, install Temurin 17 and Gradle 8.12.1, then run these commands first:

```sh
scripts/guards/run-job apps/android/chaincore/build/receipts/a04-source -- python3 apps/android/chaincore/tx/wire/verify-source.py
scripts/guards/run-job apps/android/chaincore/build/receipts/a04-check -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore check
```

JUnit reads `packages/vectors/out/squads/{ix,tx,pda}.json` using A-00's loader,
without rewriting oracle files. Builder tests cover 15 matching instruction cases
(9 votes, 4 executes and 2 compute instructions), 5 matching transaction cases,
and 14 PDA derivations. Wire tests additionally encode all 6 transaction vectors,
including the generic create transaction with two signature slots. Assertions
compare every data byte, account order and privilege, message byte, wire byte,
signature slot and required signer. Focused failure tests cover corrupt metadata,
lengths and indexes, missing/short/duplicate tables, truncation, additional signers,
size limits, exact integer limits, table ordering and prelude ordering.

Acceptance remains open until the JVM tests pass in CI. No live RPC check, funded
key, transaction submission, VM lease or paid service is needed for this task.
