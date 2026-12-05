# Web Signing Flow Security Follow-up (FIX-WEBSIGN)

Follow-up audit and fix of the web signing path (`apps/web/src/features/sign/**`) against the Android signing review findings (`AND-01`, `AND-02`, `AND-03`, `AND-06`, and ruling c of `review-qa03b-android.md`).

## Summary of Findings

| Id | Status on web baseline | Baseline location | Fix summary |
|---|---|---|---|
| AND-01 | Present (confirmed) | `apps/web/src/features/sign/model.ts:80-119`, `model.ts:205-211`, `useSignFlow.ts:96,146-178`, `SignSheet.tsx:71,317-331`, `engine.test.ts:347` | Hard-blocked `approve`, `approveAndExecute`, and `execute` in `model.ts` (`blockFor`) and `flow.ts` (`check` and `confirm`, before and after freshness refresh) whenever any decoded action is `unknown` or `UNKNOWN_PROGRAM` is present. Removed the acknowledgement checkbox path in `needsAck`. Preserved raw instruction display, warnings, and defensive `reject`/`cancel`. |
| AND-02 | Present | `apps/web/src/features/sign/intent.ts:61-73`, `useSignFlow.ts:149,174-180`, `SignPage.tsx:317-328` | Added pure-TypeScript RFC 8032 Ed25519 verification (`ed25519.ts`) and `verifySignedTransaction` (`intent.ts`) verifying canonical wire encoding, packet limit, cleared message equality, slot count, fee payer, preserved signatures, and Ed25519 signatures for the connected key and all required signers before `engine.send`. Refused wallets without `solana:signTransaction` (sign-and-send-only) before the hold in `flow.ts`, `SignPage.tsx`, and `SignSheet.tsx`. Ignored unrelated signature strings returned by `engine.send` in favour of the verified wire signature. |
| AND-03 | Partially present (baseline read verified, enumeration failure and unverified decoder fallback incomplete) | `apps/web/src/features/sign/engine.ts:185-190`, `live.ts:36-40` | `engine.ts` already called `loadSpendingLimitsVerified` on both endpoints and never invented an empty list on happy paths or missing readers. Closed the remaining gaps: non-mismatch spending-limit enumeration failure now passes `spendingLimitsVerified: false` instead of throwing an opaque error that also blocked `reject`/`cancel`, and `livePayloadDecoder` defaults unverified snapshots to `"Effect unknown"` (never `"No change"` or `"0 spending limits"`) plus `UNKNOWN_PROGRAM`, hard-blocking `approve`, `approveAndExecute`, and `execute` while keeping `reject` and `cancel` open. Endpoint disagreement still stops as `mismatch`. |
| AND-06 | Present | `apps/web/src/features/sign/useSignFlow.ts:163-197`, `SignSheet.tsx:267,335-400`, `SignPage.tsx:309`, `engine.ts:254-271`, `live.ts:101` | Added a process-local `PendingStore` and framework-free controller (`flow.ts`) wired by `useSignFlow.ts`. Immediately after Ed25519 verification and before `engine.send`, the verified signature is recorded and phase enters `sending` (removing `Back`, disabling dismiss, ignoring `retry`). Only explicit non-retryable JSON-RPC preflight errors (`-32002`, `-32003`, `-32602`, excluding `already been processed`) yield `"Not sent"`; timeouts, transport errors, `AlreadyProcessed`, and mismatched RPC responses never yield `"Not sent"` and check both endpoints via `decideSignature` (`engine.ts`, `live.ts`). Both endpoints must agree on `confirmed`, `failed`, or `expired` to unlock; otherwise the sheet stays `unsettled` (`"Check proposal"` / `"Check status"`), and closing/reopening the sheet re-checks both endpoints without allowing a second wallet request. |

## Detailed Changes

### AND-01 — Unknown instruction hard refusal
- `apps/web/src/features/sign/model.ts`: added `hasUnknownInstruction`, `isApprovalOrExecute`, `unknownInstructionBlock`, and `Block` variant `{ kind: "unknown"; title; detail }` using wording `"Unknown instruction. Cannot approve or execute."` with a single-line explanation (`"This device cannot decode every instruction in this proposal. You can still reject or cancel it."`). Updated `blockFor` for `approve`, `approveAndExecute`, and `execute` (before time-lock and lock-0 checks) and updated `needsAck` to return `false` whenever an unknown instruction or `UNKNOWN_PROGRAM` flag is present.
- `apps/web/src/features/sign/flow.ts` / `useSignFlow.ts`: enforced `blockFor` during `check` and mirrored it in `confirm` both before and after the freshness re-read, prior to opening the wallet.
- `apps/web/src/features/sign/SignSheet.tsx`: rendered the `unknown` block with the existing `StatusBlock` notice (`glyph="x" tone="stop" wrap`) while keeping decoded actions, warnings (including contradicted simulation), and raw instruction fields visible above it.
- `packages/txcheck` was not modified (frozen).

### AND-02 — Pre-send Ed25519 verification and sign-only wallet enforcement
- `apps/web/src/features/sign/ed25519.ts`: added self-contained RFC 8032 cofactorless Ed25519 verification and FIPS 180-4 SHA-512 with no Node built-ins or WebCrypto requirement. Rejects non-canonical `S >= L`, non-canonical `y >= p`, `x = 0` with sign bit `1`, and identity/low-order public keys (`8 * A == identity`).
- `apps/web/src/features/sign/intent.ts`: added `verifySignedTransaction` (canonical `parseTransaction`, packet limit `<= 1232`, exact cleared message bytes, signature count, connected fee payer, preserved pre-existing signatures, and Ed25519 verification of slot 0 against the connected member key and any other required signer slot) returning the verified base58 signature directly from wire bytes.
- `apps/web/src/features/sign/SignPage.tsx`, `model.ts`, `flow.ts`, `SignSheet.tsx`: verified that the wallet adapter actively provides `signTransaction` (guarding against dynamic removal after connect) and blocked sign-and-send-only wallets before the hold (`unsupportedWalletBlock`). Web never calls `sendTransaction`.

### AND-03 — Unverified config spending-limit baseline
- `apps/web/src/features/sign/engine.ts`: added `spendingLimitsVerified` to `PayloadDecoder` context. Kept `loadSpendingLimitsVerified` across both readers, endpoint disagreement as `mismatch`, and missing-readers refusal; on non-mismatch enumeration failure (e.g. an endpoint disables `getProgramAccounts`), passed `spendingLimitsVerified: false` rather than fabricating an empty baseline or blocking defensive votes.
- `apps/web/src/features/sign/live.ts`: updated `livePayloadDecoder` to default unverified config snapshots (`spendingLimitsVerified !== true`) to `withUnverifiedSpendingLimits`, which rewrites `removeSpendingLimit`, `removeMember`, and `addSpendingLimit` to report `"Effect unknown"` (never `"No change"` or `"0 spending limits"`) and emits `UNKNOWN_PROGRAM` so AND-01 blocks `approve`, `approveAndExecute`, and `execute` while `reject` and `cancel` stay open.

### AND-06 — Post-signature unsettled lock and dual-endpoint status decision
- `apps/web/src/features/sign/engine.ts` and `live.ts`: added `combineSignatureDecisions` and `decideSignature` querying both individual endpoint readers (`readers[0]` and `readers[1]`). `createLiveEngine` uses both single-endpoint `SolanaRpc` readers for signature decisions and broadcasts with `retries: 0`.
- `apps/web/src/features/sign/flow.ts`, `useSignFlow.ts`, and `SignSheet.tsx`: introduced `PendingStore` keyed by `(multisig, index, signer)` with action conflict matching (`approve`/`approveAndExecute`/`execute`), transitioning to `sending` with the verified signature before `engine.send`, treating only explicit non-`AlreadyProcessed` preflight JSON-RPC rejections (`-32002`, `-32003`, `-32602`) as `"Not sent"`, keeping ambiguous/timed-out/disagreeing outcomes in `unsettled` (`"Check proposal"` / `"Check status"`), and preserving the lock across sheet close/reopen until both endpoints agree on `confirmed`, `failed`, or `expired`.

## Regression Tests

All new regression tests were verified to fail on the unfixed baseline before the production fixes were applied.

- **AND-01:**
  - `apps/web/src/features/sign/model.test.ts`: `unknown instructions hard-block approve, approveAndExecute and execute with no ack path, while reject and cancel stay open (AND-01)`
  - `apps/web/src/features/sign/engine.test.ts`: `a venue instruction the venue words as unknown is flagged UNKNOWN_PROGRAM and hard-blocks approve and execute (AND-01, fix review R2)`
  - `apps/web/src/features/sign/flow.test.ts`: `AND-01 flow: unknown instruction blocks approve, approveAndExecute and execute with zero wallet calls, while reject and cancel succeed`; `AND-01 defense in depth: if a fresh read before wallet open introduces an unknown instruction, confirm refuses with zero wallet calls`
- **AND-02:**
  - `apps/web/src/features/sign/ed25519.test.ts`: `sha512 matches Node crypto across empty, short, and multi-block inputs`; `verifyEd25519 passes RFC 8032 section 7.1 test vectors 1, 2 and 3`; `verifyEd25519 rejects malleated S >= L, non-canonical y >= p, and identity/low-order public keys`; `verifySignedTransaction authenticates real Ed25519 signatures and rejects bogus, wrong-key, and altered-message bytes (AND-02)`
  - `apps/web/src/features/sign/flow.test.ts`: `AND-02 flow: bogus 0x01 signature and wrong-key signature are refused before send`; `AND-02 flow: a wallet without signTransaction (sign-and-send only) is refused for approve, approveAndExecute and execute`; `AND-02 + AND-06 flow: an unrelated signature string returned by RPC send is ignored in favour of the verified signature`
- **AND-03:**
  - `apps/web/src/features/sign/engine.test.ts`: `config spending-limit enumeration failure shows effect unknown and hard-blocks approve/execute while keeping reject/cancel open (AND-03)` (covers `RemoveSpendingLimit`, `RemoveMember`, `AddSpendingLimit`, and direct `livePayloadDecoder` calls without `spendingLimitsVerified: true`)
- **AND-06:**
  - `apps/web/src/features/sign/engine.test.ts`: `decideSignature requires both endpoints to agree on confirmed, failed, or expired (AND-06)`
  - `apps/web/src/features/sign/flow.test.ts`: `AND-06 flow: phase enters sending BEFORE send resolves, retry during send is ignored, and ambiguous send timeout never says Not sent or opens a second wallet request`; `AND-06 flow: closing the sheet mid-broadcast keeps the signature locked on reopen and only unlocks retry once both endpoints decide expired/failed`; `AND-06 flow: explicit preflight RpcError (-32002) reports Not sent, while AlreadyProcessed stays unsettled and checks both endpoints`
- **Browser suites updated:**
  - `apps/web/src/features/sign/e2e/sign.spec.ts` and `apps/web/src/features/sign/e2e/wallet.ts`: switched injected test wallet to real ephemeral Node-side Ed25519 signing, updated Proposal #7 expectations to verify unknown-instruction hard refusal (no checkbox, no hold, raw view and reject open), kept known danger-flag acknowledgement coverage on Proposal #6 (`AUTHORITY_CHANGE`), and added sign-and-send-only wallet and bogus-signature refusal checks.
  - `apps/web/e2e/sign-flows.spec.ts`: switched to `attachEd25519Wallet` with ephemeral Ed25519 keys, updated Proposal #7 expectations to verify unknown-instruction hard refusal with reject open, and kept known danger-flag acknowledgement coverage on Proposal #6.

## Out-of-Scope Change Requests

Paths outside `FIX-WEBSIGN` ownership were not modified:

1. `apps/web/src/features/proposals/Dock.tsx` and `apps/web/src/features/proposals/model.ts`: S10 proposal detail dock still offers an "Approve anyway" navigation button behind a checkbox for proposals with `UNKNOWN_PROGRAM` (S11 refuses signing on arrival, so no signature can happen, but S10 should match S11's hard block).
2. `apps/web/src/features/activity/reclaim.ts:111`: passes `squadronSnapshot(mInfo, [])` to `decodeConfigTransaction` when displaying ended config proposals for rent reclaim; should verify spending limits or mark baseline unknown.
3. `packages/decode/src/config/actions.ts`: add an explicit `spendingLimitBaseline: "verified" | "unknown"` option to `ConfigContext` (mirroring Kotlin `ConfigDecoder.kt`) so all callers inherit `"Effect unknown"` by default.
4. `apps/web/e2e-mobile/wallet.ts` and `apps/web/e2e-mobile/mobile.spec.ts`: uses non-Ed25519 stub signature bytes; update to use an ephemeral Ed25519 keypair with `scenario.signer` now that S11 enforces RFC 8032 Ed25519 verification before send.

## Verification

- `npm -w @opensquadron/web test`: PASS (`436/436`, including 45/45 in `apps/web/src/features/sign/**`, up from 421/421 baseline).
- `npm run typecheck`: PASS (exit 0 across all workspaces).
- Guards (`scripts/guards/check-frozen`, `check-boundaries`, `text-gate`, `secret-scan`): PASS (`errors=0`).
- `ops/run-box/web-gate.sh /home/claude/code/opensquadron-wt/FIX-WEBSIGN wsign sign proposals`:
  `WEB-GATE PASS suites=2/2 tests=71/71 failed=- duration=330 log=/home/claude/claudes-world/tmp/opensquadron-ci/web-gate-wsign-20261204-203417.log`
  (`sign` 32/32, `proposals` 39/39).
- Consolidated `apps/web/e2e/sign-flows.spec.ts` also verified via `ops/run-box/web-gate.sh /home/claude/code/opensquadron-wt/FIX-WEBSIGN wsign e2e`: 20/20 passed (10 desktop + 10 phone).

## Review round 1

Follow-up fixes for both findings in `review-websign-codex.md` (`COUNTS block=1 high=0 medium=1 low=0`, base commit `a79986b`):

### Finding 1 (Block) — Remove hand-written Ed25519 verifier and verify with `@noble/curves`
- **Root cause:** `apps/web/src/features/sign/ed25519.ts` was bespoke hand-written cryptography and checked low-order points only on the public key `A`, accepting a signature with identity `R` (`01 00…00`, `S = H(R‖A‖M)·a mod L`).
- **Changes:**
  - Deleted `apps/web/src/features/sign/ed25519.ts`.
  - Added `"@noble/curves": "2.4.0"` as a direct dependency of `@opensquadron/web` (`apps/web/package.json`), pinning the exact version already locked in `package-lock.json` (`git diff package-lock.json` adds only the single dependency line under `apps/web`; zero new packages added).
  - Replaced `verifyEd25519` in `apps/web/src/features/sign/intent.ts` using `@noble/curves/ed25519.js`: exact `Uint8Array` and length checks (`64` bytes signature, `32` bytes public key) before calling the library, canonical point decoding (`ed25519.Point.fromBytes(..., false)`), explicit rejection of identity or small-order `R` (`rPoint.is0() || rPoint.isSmallOrder()`) and identity or small-order public key `A` (`aPoint.is0() || aPoint.isSmallOrder()`), and strict RFC 8032 verification (`ed25519.verify(signature, message, publicKey, { zip215: false })`). Public function names (`verifyEd25519`, `verifySignedTransaction`) are unchanged.
- **Tests (`apps/web/src/features/sign/ed25519.test.ts`):**
  - `verifyEd25519 passes RFC 8032 section 7.1 test vectors 1, 2 and 3`
  - `verifyEd25519 rejects malleated S >= L, non-canonical y >= p, and identity/low-order public keys` (covers `S = s + L`, `S = L`, non-canonical `y >= p` for both `A` and `R`)
  - `verifyEd25519 and verifySignedTransaction reject identity R, small-order R, small-order public keys, wrong lengths, and wrong messages (FIX-WEBSIGN2)` (failed before the fix on identity `R`; covers identity `R`, all 7 non-identity 8-torsion `R` points, all 8 torsion public keys paired with a prime-order `R`, wrong signature/key lengths, and valid signature for a different message)
  - `verifySignedTransaction authenticates real Ed25519 signatures and rejects bogus, wrong-key, and altered-message bytes (AND-02)`

### Finding 2 (Medium) — Durable pending-submission lock in browser storage and expiry plausibility checks
- **Root cause:** `defaultPendingStore` in `apps/web/src/features/sign/flow.ts` held pending signed submissions in process memory only, so reloading between sign and dual-endpoint decision lost the lock and allowed a second wallet request while the first transaction could still land. In addition, `decideSignature` in `apps/web/src/features/sign/engine.ts` accepted two `TransactionExpiredError` results without checking slot/block-height plausibility or cross-endpoint height agreement.
- **Changes:**
  - Added `apps/web/src/features/sign/pending.ts` (re-exported from `flow.ts`) implementing durable `PendingStore` persistence in `window.localStorage` under keys scoped by squadron and member key (`opensquadron.sign.pending.v1:<multisig>:<signer>`). Persists only non-secret metadata (`v`, `multisig`, `index`, `action`, `signer`, `signature`, `lastValidBlockHeight`, `createdAt`).
  - `createSignFlowController` (`apps/web/src/features/sign/flow.ts`) reads persisted pending records in `start()`, at the start of `confirm()`, and again right before opening the wallet (after freshness refresh), and listens to cross-tab `storage` events. Any matching/conflicting pending record is decided via dual-endpoint `decideSignature` before the wallet can open again, and is cleared only on a decided outcome (`preflightRefused`, `confirmed`, `failed`, `expired`).
  - Unparseable or malformed storage records return `{ status: "corrupt" }` without overwriting or deleting storage and transition to `blocked` (`block.kind === "pendingCorrupt"` in `model.ts`, rendered with a `"Check again"` re-check action in `SignSheet.tsx`), never silently unlocking.
  - Unavailable or unwritable browser storage (private mode / `SecurityError` / `QuotaExceededError`) falls back to the in-memory lock and reports `storageMode: "memoryFallback"` and `storageNotice` on `Phase` (rendered in `SignSheet.tsx`).
  - Added expiry plausibility checks in `apps/web/src/features/sign/engine.ts` (`decideOnEndpoint`, `combineSignatureDecisions`): requires `blockHeight > lastValidBlockHeight`, rejects `blockHeight >= slot` when `slot > 0` (slot-as-height bug), and requires both endpoints' reported block heights and slots to agree within `MAX_EXPIRY_HEIGHT_GAP` (`150`).
- **Tests (`apps/web/src/features/sign/flow.test.ts`, `apps/web/src/features/sign/engine.test.ts`):**
  - `FIX-WEBSIGN2 reload: pending submission survives page reload in browser storage and blocks a second wallet request until both endpoints decide` (failed before the fix)
  - `FIX-WEBSIGN2 two tabs: a second tab already ready or opened later sees the persisted record and never opens a second wallet request`
  - `FIX-WEBSIGN2 scoping: a pending record for one member does not block a different member on the same proposal`
  - `FIX-WEBSIGN2 scoping: a pending record for one proposal does not block a different proposal for the same member`
  - `FIX-WEBSIGN2 corrupt record: unparseable or malformed storage record blocks with pendingCorrupt, never silently unlocks, and allows re-check`
  - `FIX-WEBSIGN2 private mode: unavailable or unwritable browser storage falls back to in-memory lock and says so in the state`
  - `decideSignature requires both endpoints to agree on confirmed, failed, or expired (AND-06)` (extended with `blockHeight == slot` and >150-block height disagreement cases, which failed before the fix)

### Review round 1 verification
- `npm -w @opensquadron/web test`: PASS (`442/442`, including `51/51` in `apps/web/src/features/sign/**`).
- `npm run typecheck`: PASS (exit 0 across all workspaces).
- `npm ls @noble/curves`: `@opensquadron/web` depends directly on `@noble/curves@2.4.0` (exact version already locked; `package-lock.json` gained no new package).
- Guards (`scripts/guards/check-boundaries`, `text-gate`, `secret-scan`, `check-frozen --base a79986b --label contract-cr`): PASS (`errors=0`).
- `ops/run-box/web-gate.sh /home/claude/code/opensquadron-wt/FIX-WEBSIGN2 wsign2 sign proposals`:
  `WEB-GATE PASS suites=2/2 tests=71/71 failed=- duration=1064 log=/home/claude/claudes-world/tmp/opensquadron-ci/web-gate-wsign2-20261204-211443.log`

## Review round 2

Follow-up fixes for all four Medium findings in `review-websign2-codex.md` (`COUNTS block=0 high=0 medium=4 low=0`, base commit `d2660a7`). Signature verification in `apps/web/src/features/sign/intent.ts` was accepted as-is and left untouched.

### Finding 1 (Medium) — Refuse broadcast when persisting pending lock fails (`flow.ts:469`)
- **Root cause:** When browser storage was otherwise writable (`persistent` mode) and persisting the pending record threw `QuotaExceededError` (or any storage write error), `PendingStore.set` silently downgraded to an in-memory lock and `flow.ts` still broadcast the transaction, losing lock protection across reload while the transaction could still land.
- **Changes:**
  - `apps/web/src/features/sign/pending.ts`: separated initial private-browsing capability probing (`#capability === "unavailable"`, shown before the hold) from transient/quota write failures when persistent storage is available. Added `preflightWrite(action)` to verify a record-sized write before opening the wallet, and updated `set(entry, { allowMemoryOnly })` to return `{ status: "persisted" | "memoryFallback" | "conflict" | "failed" }` (with atomic rollback across buckets for `approveAndExecute`). Kept `unsentSignedB64` strictly in memory (never serialized to browser storage).
  - `apps/web/src/features/sign/model.ts`, `flow.ts`, `useSignFlow.ts`, `SignPage.tsx`, `SignSheet.tsx`: added `pendingPersist` block state (`hasSignedTx: false` on pre-write failure, aborting before opening the wallet; `hasSignedTx: true` on post-wallet failure, holding the verified signed transaction in memory without broadcasting). Added `retry()` persistence retry (re-persists and broadcasts the held signed transaction without re-opening the wallet once storage succeeds) and explicit `continueMemoryOnly()` continuation (broadcasts the held transaction or returns to `ready` in explicit `memoryFallback` mode with `STORAGE_UNAVAILABLE_NOTICE` shown).
- **Regression test (`apps/web/src/features/sign/flow.test.ts`, failed before the fix):**
  - `FIX-WEBSIGN3 F1: storage write failure aborts before wallet on pre-write failure and refuses to broadcast after wallet return until persisted or memory-only opt-in`

### Finding 2 (Medium) — Exclusive cross-tab lock across read, wallet, and persist (`flow.ts:428`)
- **Root cause:** Two tabs could both observe no persisted pending record, open wallets concurrently, and overwrite each other's pending record after their wallets returned.
- **Changes:**
  - `apps/web/src/features/sign/pending.ts`: added `crossTabLockNames`, `withCrossTabLock`, and `isLockedElsewhere`. Uses the Web Locks API (`navigator.locks.request(..., { mode: "exclusive", ifAvailable: true })`) where available, with a storage-based compare-and-set fallback carrying a cryptographically random owner id (`crypto.getRandomValues`), immediate and post-yield re-read after write, lease heartbeat renewal, ownership-checked release, and a `stillOwned()` check right before wallet open. Lock names are canonical and sorted (`execute` scoped to squadron+proposal; votes scoped to squadron+proposal+action+signer; `approveAndExecute` acquires both canonical locks in sorted order with rollback on contention).
  - `apps/web/src/features/sign/model.ts`, `flow.ts`, `SignSheet.tsx`: `confirm()` acquires the exclusive cross-tab lock before reading storage and holds it through the chain re-read, pre-write probe, wallet sign, signature verification, and durable pending-record write (releasing right after write, before broadcast). Contended tabs transition immediately to `blocked` (`signingInOtherTab`: `"Signing in another tab"`), and `start()` checks `isLockedElsewhere`.
- **Regression test (`apps/web/src/features/sign/flow.test.ts`, failed before the fix):**
  - `FIX-WEBSIGN3 F2: two tabs racing confirm serialize via Web Locks and storage CAS fallback, and loser shows Signing in another tab`

### Finding 3 (Medium) — Proposal-scoped `execute` lock visible across members (`pending.ts:81`)
- **Root cause:** Pending records were keyed only by `(multisig, signer)`, so an unsettled `execute` (or `approveAndExecute`) signed by member A was invisible to member B on the same proposal.
- **Changes:**
  - `apps/web/src/features/sign/pending.ts`: added `pendingExecuteStorageKey(multisig, index)` (`opensquadron.sign.pending.v1:execute:<multisig>:<index>`), `parseExecuteBucket`, `isExecutionAction`, and `entryConflicts`. Plain `execute` records persist under `(multisig, index)`, votes (`approve`, `reject`, `cancel`) remain under `(multisig, signer)`, and `approveAndExecute` persists atomically to both scopes. `watchedStorageKeys` subscribes execution sheets to the proposal-scoped execute key as well.
  - `apps/web/src/features/sign/flow.ts`, `SignSheet.tsx`: attached `otherSigner` when `entry.signer !== signer`, displaying another member's pending execute as theirs (`Pending execute signed by another member (...)`), resolving confirmed other-member executes to `blocked` (`Executed. Nothing to sign.`), and attributing expired/failed outcomes to the other member before unlocking retry.
- **Regression test (`apps/web/src/features/sign/flow.test.ts`, failed before the fix):**
  - `FIX-WEBSIGN3 F3: execute pending lock is scoped by squadron and proposal so member B sees member A unsettled execute as theirs`

### Finding 4 (Medium) — Explicit settlement tombstones and unconditional pre-wallet dual-endpoint proposal re-read (`pending.ts:325`, `flow.ts`)
- **Root cause:** `PendingStore.lookup` treated a missing persisted key as proof another tab had settled it and deleted the in-memory lock. In addition, before opening the wallet, `confirm()` only re-read the proposal from both endpoints when `now() - r.at > FRESH_MS` (20 s).
- **Pre-wallet chain re-read audit (baseline `d2660a7`):** Partially existed, gated by `FRESH_MS`. `model.ts:120-162` (`blockFor`) already refused when `read.status === "executed"`, `read.approved.includes(key)`, `read.rejected.includes(key)`, or `read.cancelled.includes(key)`, and `flow.ts:306,317` (`check()`, called on `start()`) performed a two-endpoint `engine.read` + `blockFor`. However, `flow.ts:394` (`confirm()`) only ran `blockFor` against the cached `r.read`, and `flow.ts:407-424` only re-read from both endpoints when `now() - r.at > FRESH_MS` (20 s), so approvals or executions landing within 20 s were not caught before opening the wallet.
- **Changes:**
  - `apps/web/src/features/sign/pending.ts`: added explicit `SettlementTombstone` records (`opensquadron.sign.settled.v1:...` and `opensquadron.sign.settled.v1:execute:...`, validated by `parseTombstoneBucket` and pruned after `DEFAULT_TOMBSTONE_TTL_MS` = 24 h / max 64 per bucket). `PendingStore.clear(entry, outcome, nowMs)` writes the tombstone BEFORE removing the pending key (retrying after removal if quota was tight). `lookup` drops a local mirror ONLY when a valid, non-expired tombstone matches that exact signature; unexplained absence (or a corrupt tombstone) retains the lock in memory, restores persistence best-effort, and forces a dual-endpoint signature status re-check.
  - `apps/web/src/features/sign/flow.ts`: inside the exclusive cross-tab lock in `confirm()`, unconditionally executes a fresh two-endpoint `engine.read(multisig, index)` + `blockFor` + `sameShown` check before ANY wallet request (even when `now() - r.at <= FRESH_MS`), refusing immediately when the chain already shows this member's approval, execution, mismatch, unknown instruction, or any change from what was shown.
- **Regression tests (`apps/web/src/features/sign/flow.test.ts`, `model.test.ts`, failed before the fix):**
  - `FIX-WEBSIGN3 F4: deleted storage key without tombstone keeps lock and re-checks both endpoints, tombstones settle and prune, and confirm always re-reads chain before wallet`
  - `pendingPersist and signingInOtherTab blocks carry clear wording (FIX-WEBSIGN3)`

### Review round 2 verification
- `npm -w @opensquadron/web test`: PASS (`447/447`, including `56/56` in `apps/web/src/features/sign/**`, up from `442/442` / `51/51`).
- `npm run typecheck`: PASS (exit 0 across all workspaces).
- Guards (`scripts/guards/check-frozen --base d2660a7`, `check-boundaries`, `text-gate`, `secret-scan`): PASS (`errors=0`).
- `ops/run-box/web-gate.sh /home/claude/code/opensquadron-wt/FIX-WEBSIGN3 wsign3 sign proposals`:
  `WEB-GATE PASS suites=2/2 tests=71/71 failed=- duration=315 log=/home/claude/claudes-world/tmp/opensquadron-ci/web-gate-wsign3-20261204-215840.log`
