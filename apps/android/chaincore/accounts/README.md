# Squads account decoding

`SquadsAccounts.decode(owner, data, expectedType)` decodes verified Squads v4
account bytes into typed SDK wire records. Pass the expected account name at
typed call sites. The decoder rejects a different owner, discriminator, account
type, unknown variant tag, truncated field or vector length that exceeds the
remaining input. It has no RPC, server or signing dependency.

The device must compare the full account data from two independent endpoints
and verify its PDA before using the record for signing. Successful parsing
does not establish endpoint agreement, account identity, message validity or
permission to execute. Trailing allocated storage is ignored during parsing,
as in the SDK, and must remain part of the endpoint byte comparison.

The records deliberately retain the SDK account representation. They are not
copies of the contracts' projected `SquadronSnapshot` or `ProposalView` models.
All unsigned and signed 64-bit values are decimal strings, including timestamps;
32-bit unsigned values use `Long`. Byte arrays and indexes are integer lists in
the range 0–255. `toJson()` retains the oracle's field names and `__kind` variants.
Stored messages use Borsh u32 lengths. Compact proposal-creation message codecs
and lookup-table resolution belong to their respective chaincore areas.

The five approver account types are covered, together with Batch,
VaultBatchTransaction, TransactionBuffer and ProgramConfig so every case in
`packages/vectors/out/squads/accounts.json` is exercised. Protocol layouts were
checked against the read-only Squads v4 generated account/type schemas and the
SDK 2.1.4 golden corpus. This implementation is written in Kotlin without
porting source from another project.

Run the local source/input check without invoking a compiler:

```sh
scripts/guards/run-job apps/android/chaincore/accounts/evidence/source-preflight -- python3 apps/android/chaincore/accounts/verify-source.py
```

On the CI runner with Java 17 and Gradle 8.12.1, first run the focused tests,
then the chaincore job's check:

```sh
scripts/guards/run-job apps/android/chaincore/build/receipts/accounts -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore test --tests opensquadron.chaincore.accounts.AccountsVectorTest
scripts/guards/run-job apps/android/chaincore/build/receipts/check -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore check
```

The focused suite declares 30 field-equality cases, 30 truncation sweeps,
30 allocated-storage cases and six boundary/guard tests. It reads the committed
oracle directly through `VectorLoader`; no local fixture copy replaces it.
The existing chaincore CI workflow discovers these sources automatically.
Source checks are not a Kotlin compilation or a vector parity result.
