# FIX-RPC signing review follow-up

Only `packages/solana` is authorized by the FIX-RPC brief. Shared contracts,
workspace manifests and lockfiles are frozen. No files outside this package
were changed. This task does not claim the entire signing review is closed.

| Finding | Package result | Remaining owner action |
| --- | --- | --- |
| MEDIUM-4 | HTTPS except loopback; ICANN registrable-domain comparison; actual pair returned in `VerifiedRead.endpoints`. | Server proxy upstream guard and endpoint display below. |
| MEDIUM-5 | After height exceeds expiry, reread signature history on that height provider; handle success/failure/finalization before expiry; retain observed landing across null polls. | None. |
| LOW-1 | Refuse `processed`; reread a mismatch once at the greater slot with the same commitment and pair; reject final slot gaps above 150. | Extend frozen evidence to record both slots and commitment. |
| LOW-2 | Refuse signing reads above 100 addresses before any request. Ordinary reads retain chunking. | None. |
| LOW-3 | Skip unavailable primaries to select a healthy independent pair. Each request is pinned; after selecting the second leg, failure rejects without choosing a replacement. | None. |
| LOW-4 | Hash the existence tag plus bytes: absent SHA-256(`00`), present SHA-256(`01 || data`). | Update frozen schema documentation to describe the tag. |
| LOW-5 | Unpinned protocol errors fail over without same-provider retry; pinned protocol errors still reject immediately. | None. |
| LOW-8 | No builder changes: compute measurements and blockhash expiry remain unverified by this task. | Squads builder and block-height contract below. |
| LOW-9 | Existing exact `getPriorityFee` helper is available; this package does not build transactions. | Squads compute-price and heap changes below. |

## CR-RPC-1 — frozen evidence contract (LOW-1, LOW-4)

Owner: contracts. In `packages/contracts/src/core/base.ts`, extend
`VerifiedRead.accounts[]` and `VerifiedReadSchema` to carry both endpoint slots
in tuple order, and record the agreed `confirmed` or `finalized` commitment.
Keep `slot` as the first leg for compatibility. Update the `dataHash` description
to state SHA-256 of the existence tag plus account data. Update generated native
models/schemas through the contracts workflow. Then the Solana implementation
can populate the new declared fields without inventing a parallel shared type.
Acceptance: endpoint slots 100 and 102 are both visible in evidence; matching
bytes with a gap of 151 reject; evidence records the selected commitment.

## CR-RPC-2 — hosted proxy and signing UI (MEDIUM-4)

Owners: server core/RPC route and each signing UI. Refuse to start the hosted
proxy when its upstream host equals the public client default
`api.mainnet-beta.solana.com`. Show the returned second endpoint's identity on
the signing confirmation screen, with credentials redacted. Domain comparison
cannot detect two unrelated proxies whose upstream is the same provider.
Acceptance: hosted defaults cannot verify against their own upstream; the user
can inspect the independent provider that supplied the second read.

## CR-RPC-3 — compute floor and independent expiry height (LOW-8)

Owners: Squads write and contracts. In `packages/squads/src/write/wire.ts`, apply
a purpose-specific minimum compute limit even when simulation reports one CU.
Cross-check `lastValidBlockHeight` against `getBlockHeight` on the other
independent HTTPS endpoint at the same commitment, rejecting an inflated expiry.
Declare the necessary block-height/provenance API through frozen contracts
before the builder uses it. Do not substitute slot for block height, or invent
an undeclared cross-package helper. Acceptance: `unitsConsumed: 1` cannot lower
the budget below its purpose's floor; an inflated expiry is refused before signing.
The review's builder regressions belong in Squads write tests, outside this task.

## CR-RPC-4 — priority price and conditional heap (LOW-9)

Owner: Squads write, with any public option change batched by contracts.
In `packages/squads/src/write/wire.ts`, accept an optional exact micro-lamport
price, obtain a suggested price through `getPriorityFee`, cap total priority
lamports using txcheck's `maxPriorityFeeLamports`, and emit `setComputeUnitPrice`.
Request the 256-KiB heap only for execute or a declared large-message threshold.
Acceptance: a simple approval has a bounded price and no unnecessary heap
instruction; execute/large-message behavior remains covered by txcheck.

## FOLLOWUPS-CORE update

CR-RPC-2 remains with server/signing UI owners outside this task's paths.
CR-RPC-3's purpose floors are now implemented in Squads, including combined
vote/execute; independent expiry validation still requires the declared
block-height/provenance contract above. CR-RPC-4's builder work now emits exact,
capped prices using `getPriorityFee` when the supplied RPC has that existing
helper, and omits heap requests except for execute. Public fee overrides still
need contracts. See `packages/squads/src/write/FOLLOWUPS-CORE.md` for precise limits and
instruments. No Solana RPC implementation or frozen contract was changed here.

## CR-RPC-5 — declare the Clock read (QA-03a BLOCKER-3)

Owner: contracts. `SolanaRpc.readClock(o?: ReadOptions): Promise<ClockRead>` is
implemented in this package (rule in `src/clock.ts`, documented in the README)
and `@opensquadron/squads` uses it by feature detection, falling back to the
stricter byte-for-byte `readVerified` for an `Rpc` without it. Declare it in
`packages/contracts/src/core/rpc.ts` as an `RpcHelpers` member, with `ClockRead`
(`clock: { slot; epoch; unixTimestamp } | null`, `read: { match; endpoints:
[string, string]; slots: [number, number] }`) and its schema, so callers can
type it without importing `@opensquadron/solana`. Acceptance: the squads time
lock check types `readClock` through the contract and the feature detection
is removed.

Status: declared in `packages/contracts/src/core/rpc.ts` at integration of batch 8 (`Clock`,
`ClockRead`, `ClockSchema`, `ClockReadSchema`, `RpcHelpers.readClock`). Open: squads to type
`readClock` through the contract and drop the feature detection.

## CR-VEN02-1 — priority fee bounds and expiry classification (FIX-VEN02 CR-1)

Owner: contracts (`packages/contracts/src/core/rpc.ts`).

1. Add optional `PriorityFeeOptions` (`floorMicroLamports?: U64 | bigint; ceilingMicroLamports?: U64 | bigint`, defaults `10_000n` and `50_000n`) as an optional third parameter to `RpcHelpers.getPriorityFee(writableAccounts?, percentile?, options?)`.
2. Document/declare `TransactionExpiredError` (`code: 'TX_EXPIRED'`, `safeToRebuild: true`, `resendAllowed: false`) and `ConfirmationClassification` returned by `classifyConfirmationStatus` so apps and tools can distinguish an unlanded expired transaction ("expired, safe to rebuild" with a fresh blockhash) from a landed execution failure without string-matching error text.

Implemented additively behind optional parameters in `packages/solana/src/fees.ts` and `packages/solana/src/client.ts`; frozen `packages/contracts` is unchanged.
