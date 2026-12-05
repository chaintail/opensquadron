# FIX-SQUADS change requests

Shared contracts (`packages/contracts`), manifests and compile-route consumers
are outside `packages/squads/src/write/`. Only open requests remain below;
CR-3, CR-4 and CR-VEN02-1 were closed in FOLLOWUPS-CORE and FIX-SETTLE and
removed (see [FOLLOWUPS-CORE.md](./FOLLOWUPS-CORE.md) for historical notes).

## CR-1 — HIGH-1: expose the exact stored message binding

Owner: contracts (`packages/contracts/src/core/squads.ts`, its schemas and
schema fixtures). Add `innerMessageHash?: string` to `PreparedTx`, validated as
64 lowercase hex digits, defined as SHA-256 of the compact Squads inner message
bytes (not the outer Solana message or VaultTransaction account bytes).

After that merges, the write builder must populate it on each `proposal.create`
result using the same SDK serialization and selected inner lookup tables that
produce the inline instruction or final buffer hash. The UI must render/check
those bytes before confirmation. Do not add an undeclared local replacement for
`PreparedTx`: currently neither its type nor its schema carries this field.
The callback substitution and collision-content vulnerability itself is fixed:
a changed rebuild throws `PlanChanged` with `plan` and `transactionIndex`, returns
no transaction, and requires a fresh review. The caller must refresh BuildEnv
before resubmitting because the index can move again during review.

FIX-RPC2 status (stays): `packages/contracts/src/core/squads.ts` is frozen and `PreparedTx`/`PreparedTxSchema` do not yet declare `innerMessageHash`.

## CR-2 — LOW-10: preserve the reviewed account hash through the public API

Owner: contracts (`packages/contracts/src/core/builders.ts` plus generated schema
fixtures and compile-route consumers). Add `expectedTransactionHash?: string` to
`VoteArgs` and `VoteArgsSchema`, validated as 64 lowercase hex digits. It means
SHA-256 of the complete verified transaction account's raw data (VaultTransaction
or ConfigTransaction). It is distinct from both CR-1's inner-message hash and
the existence-tagged `VerifiedRead.dataHash` receipt.

The write builder already snapshots, validates and compares this optional field
when present on a direct call (including vault/config approve-and-execute),
recomputing SHA-256 from verified bytes. It never trusts a caller-supplied read
receipt. The frozen argument type cannot advertise the field, and
`VoteArgsSchema`/`CompileRequestSchema` currently strip it before a
compile-route call reaches the builder. Public API completion is still open.

FIX-RPC2 status (stays): builder-side hash binding is already implemented and tested in `packages/squads/src/write/`, but frozen `packages/contracts/src/core/builders.ts` does not yet add `expectedTransactionHash` to `VoteArgs`/`VoteArgsSchema` (and compile-route consumers are outside owned paths).
