# FIX-RPC signing review follow-up

Shared contracts (`packages/contracts`), workspace manifests and lockfiles are
frozen. Only requests still open remain below; CR-RPC-4, CR-RPC-5 and
CR-VEN02-1 were closed in FOLLOWUPS-CORE, batch 8 and FIX-SETTLE and removed.

## CR-RPC-1 — frozen evidence contract (LOW-1, LOW-4)

Owner: contracts. In `packages/contracts/src/core/base.ts`, extend
`VerifiedRead.accounts[]` and `VerifiedReadSchema` to carry both endpoint slots
in tuple order, and record the agreed `confirmed` or `finalized` commitment.
Keep `slot` as the first leg for compatibility. Update generated native
models/schemas through the contracts workflow. Then the Solana implementation
can populate the new declared fields without inventing a parallel shared type.
Acceptance: endpoint slots 100 and 102 are both visible in evidence; matching
bytes with a gap of 151 reject; evidence records the selected commitment.

FIX-RPC2 status (stays): `packages/contracts/src/core/base.ts` is frozen and does not yet add both endpoint slots or `commitment` to `VerifiedRead`/`VerifiedReadSchema` (the v1.3 `dataHash` tag description is already merged).

## CR-RPC-2 — hosted proxy and signing UI (MEDIUM-4)

Owners: server core/RPC route and each signing UI. Refuse to start the hosted
proxy when its upstream host equals the public client default
`api.mainnet-beta.solana.com`. Show the returned second endpoint's identity on
the signing confirmation screen, with credentials redacted. Domain comparison
cannot detect two unrelated proxies whose upstream is the same provider.
Acceptance: hosted defaults cannot verify against their own upstream; the user
can inspect the independent provider that supplied the second read.

FIX-RPC2 status (stays): requires changes in `apps/server` and the signing UIs (`apps/web`, `apps/android`, `apps/ios`), all outside this task's owned paths.

## CR-RPC-3 — compute floor and independent expiry height (LOW-8)

Owners: Squads write and contracts. In `packages/squads/src/write/wire.ts`,
purpose-specific minimum compute limits are implemented (including combined
vote/execute). Cross-check `lastValidBlockHeight` against block height on the
other independent HTTPS endpoint at the same commitment, rejecting an inflated
expiry. Declare the necessary block-height/provenance API through frozen
contracts before the builder uses it. Do not substitute slot for block height,
or invent an undeclared cross-package helper. Acceptance: `unitsConsumed: 1`
cannot lower the budget below its purpose's floor; an inflated expiry is refused
before signing.

FIX-RPC2 status (stays): purpose compute floors are already implemented in `packages/squads/src/write/wire.ts`, but the independent expiry cross-check requires frozen `packages/contracts/src/core/rpc.ts` to declare a block-height/provenance API on `Rpc`/`RpcHelpers`.

## CR-RPC-6 — blockhash expiry decision and per-endpoint batch limits (FIX-RPC2)

Owner: contracts (`packages/contracts/src/core/rpc.ts`). Declare
`BlockhashExpiryDecision` (`expired` | `valid` | `unknown` with
`reason: "unknown, ask again"`), `RpcHelpers.checkBlockhashExpiry(lastValidBlockHeight, o?)`,
and (to unblock CR-RPC-3) `Blockhash.endpoint` / two-endpoint block-height
provenance in frozen contracts so cross-package callers can type two-endpoint
expiry checks without importing `@opensquadron/solana` directly.
