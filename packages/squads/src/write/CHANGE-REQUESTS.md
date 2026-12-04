# FIX-SQUADS change requests

No file outside `packages/squads/src/write/` was changed. Contracts and manifests
remain frozen. These requests are required to finish the review's API work;
passing offline checks do not close them.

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

## CR-2 — LOW-10: preserve the reviewed account hash through the public API

Owner: contracts (`packages/contracts/src/core/builders.ts` plus generated schema
fixtures and compile-route consumers). Add `expectedTransactionHash?: string` to
`VoteArgs` and `VoteArgsSchema`, validated as 64 lowercase hex digits. It means
SHA-256 of the complete verified transaction account's raw data (VaultTransaction
or ConfigTransaction). It is distinct from both CR-1's inner-message hash and
the existence-tagged `VerifiedRead.dataHash` receipt.

The write builder already snapshots, validates and compares this optional field
when present on a direct call, recomputing SHA-256 from verified bytes. It never
trusts a caller-supplied read receipt. The frozen argument type cannot advertise
the field, and `VoteArgsSchema`/`CompileRequestSchema` currently strip it before
a compile-route call reaches the builder. Public API completion is still open.

## CR-3 — MEDIUM-2: registry-owned permissionless prelude programs

Owners: contracts, venues and the Squads manifest owner. Provide a registry-owned
allow-list of permissionless prelude program IDs, available through public
exports and explicit trusted builder configuration; declare any new workspace
dependency in the frozen manifest/lockfile. It must not be computed from the
prelude being checked or supplied by an untrusted venue/server response.

The current registry has no such list. Until it exists, execute refuses every
nonempty prelude, explicitly rejecting System/Squads/ComputeBudget instructions
and any key naming the connected member or any signer. `preludePrograms` is
empty. Existing empty Jupiter preludes work; Percolator refresh preludes are
blocked. After registry integration, allow only registered programs while keeping
the key/program checks and emit metadata from the registry-validated selection.

## CR-4 — declare the regression suite's verifier dependency

Owner: manifest/lockfile owner. Add `@opensquadron/txcheck: "*"` to the Squads
workspace's devDependencies. The new regression tests import its public export;
it is already installed by this repository's `npm ci` and every check runs here.
No production runtime dependency on txcheck is introduced.

## FOLLOWUPS-CORE update

The preceding sections describe the original FIX-SQUADS handoff. CR-1 and the
public schema part of CR-2 still require contracts. CR-2 now checks direct config
approve-and-execute as well, with the binding snapshotted before any read.
CR-3 is closed by importing txcheck's fixed public list; CR-4 is closed in the
Squads manifest (dev plus runtime peer declaration). The lockfile metadata
synchronization is outside this task's paths. See
[the current disposition](./FOLLOWUPS-CORE.md) for all residual owner work.

## CR-VEN02-1 — priority fee floor/ceiling options in write builders (FIX-VEN02 CR-1)

Owner: contracts (`packages/contracts/src/core/builders.ts`).

`prepare()` in `packages/squads/src/write/wire.ts` now applies the default priority-fee
floor (10,000 micro-lamports/CU) and ceiling (50,000 micro-lamports/CU) whenever the RPC
implements `getPriorityFee`, while enforcing txcheck's `DEFAULT_MAX_PRIORITY_FEE_LAMPORTS`
(5,000,000 lamports) cap across all compute unit limits up to 1,400,000 CU. `createSquadsWriteBuilders`
exposes these bounds additively via an optional third parameter (`WriteBuilderOptions`).
If callers need per-request fee bounds through `SquadsBuilders` or `POST /v1/compile`,
add optional `priorityFee?: { floorMicroLamports?: U64; ceilingMicroLamports?: U64 }` to the
frozen builder argument schemas. Frozen `packages/contracts` is unchanged.
