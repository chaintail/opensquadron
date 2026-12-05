| Id | Severity | File and line | Defect |
|---|---|---|---|
| AND-01 | Block | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignUiState.kt:371`, `SignFlowStateHolder.kt:106` | An unknown instruction is an acknowledgeable warning, allowing approval and execution without a complete local decode. |
| AND-02 | High | `apps/android/app/src/main/kotlin/com/opensquadron/app/wallet/WalletBridge.kt:143`, `WalletBridge.kt:188` | Wallet signatures are accepted without verifying them against the cleared message and connected key, allowing unrelated transaction receipts to become successful results. |
| AND-03 | High | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignChainGateway.kt:309`, `SignChainGateway.kt:968` | Config decoding fabricates an empty spending-limit baseline, producing false no-effect descriptions and hiding retained spending rights when a member is removed. |
| AND-04 | High | `apps/android/chaincore/decode/percolator/src/main/kotlin/opensquadron/chaincore/decode/percolator/PercolatorDecoder.kt:170`, `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignChainGateway.kt:993` | The live registry always describes a bilateral trade from its long counterparty's perspective, even when the vault owns the short leg. |
| AND-05 | Medium | `apps/android/chaincore/decode/percolator/src/main/kotlin/opensquadron/chaincore/decode/percolator/PercolatorDecoder.kt:88` | Closing a Percolator portfolio omits its arbitrary rent recipient from the decoded action, warnings and rendered description. |

Review baseline: branch `task/QA-03b`, source head `67f7e68` (including FIX-DIV and A-10). Locations below are relative to the repository root. Findings are established by exact inputs and source control flow; no Android, Kotlin, Gradle, wallet, RPC or on-chain test was executed. No network request, transaction or message was sent. Seven proposed negative regression tests are outside the repository in `/tmp/claude-1000/opensquadron-review/qa03b/Qa03bRegressionTest.kt`; their integration note is the adjacent `README.md`. They are uncompiled and unrun, not passing or failing runtime evidence.

Evidence receipts:

- `/tmp/claude-1000/opensquadron-review/qa03b/source-manifest.json`, SHA-256 `78d48125a2d45da89884ba9e491e9938520741353b11e78a7790f79e49554e85`: initial head and hashes of 129 Android Kotlin sources, including tests.
- `/tmp/claude-1000/opensquadron-review/qa03b/regression-source.json`, SHA-256 `1eded1f326b5a6104329c628669f13678c2f636c087c082bc9d7fe495898c9db`: hashes of the proposed Kotlin test and integration note; seven test methods, zero executed.
- `/tmp/claude-1000/opensquadron-review/qa03b/sdk-extract.json`, SHA-256 `40011b76c03abb4794fcafa2aacd9beb7ea1ed378d59f8048625c910b501a2e9`: provenance of the locally cached MWA 2.0.8 clientlib bytecode inspected for AND-02. This was a local dependency inspection, not a wallet run.

## AND-01 — Unknown instructions can unlock signing

**Concrete case.** Store a vault proposal containing System `AuthorizeNonceAccount`: program `11111111111111111111111111111111`, data `07 00 00 00` followed by 32 bytes of `4d`, and accounts `[N writable, V signer]`. Here `N` is a nonce account whose current authority is the locally derived vault `V`; the new authority is `base58(4d repeated 32 times)`. Both RPC endpoints return identical, correctly owned Multisig, Proposal and VaultTransaction accounts. Use an active proposal for Approve, or an approved proposal with an elapsed time lock and a successful execute simulation for Execute. The exact instruction changes nonce authority; the device does not produce a semantic action describing that change.

**Path.** In `chaincore/decode/core/.../Builtins.kt:27` and `:39`, the nonce instruction becomes `DecodedActionUnknown` plus `NONCE_USE` and `UNKNOWN_PROGRAM` danger flags. `DecoderRegistry.kt:48` marks these advisory. `data/live/VerifiedChainReader.kt:399` copies the actions and flags into the proposal. `SignRules.blockFor` (`SignUiState.kt:371–542`) checks status, membership, staleness and time lock but never blocks unknown actions. `PrepareSignUseCase` (`SignUseCases.kt:97–202`) can therefore return Ready: its verifier checks the outer Squads instruction and hashes the stored payload without requiring a complete semantic decode.

`SignRules.needsAcknowledgement` (`SignUiState.kt:545–557`) converts the danger flags to a checkbox requirement. On Ready, `SignFlowStateHolder.acknowledge(true)` (`:106–125`) enables the hold when accounts match. `canStartOrAdvanceHold` (`:340–348`) checks that checkbox and successful execute simulation, but not unknown actions. Completing the hold (`:190–192`) reaches `WalletBridge.sign` through `SignUseCases.kt:312–313`. A successful simulation proves program acceptance, not that this phone decoded every instruction. The same path accepts genuinely unregistered programs.

**Rule broken.** Approval and execution become signable while the payload still contains undecoded effects. A warning acknowledgement defeats the review brief's complete-local-decode requirement. PLAN 3.3's instruction to display raw unknown data must not be interpreted as permission to sign it under that stricter requirement.

**Smallest fix.** Add a non-acknowledgeable eligibility block for unknown or incomplete decoding before returning Ready for Approve, ApproveAndExecute and Execute; enforce it again at submission against the verified context. Preserve raw display for inspection. Reject/cancel can remain available as defensive votes. Regression sources: `unknownInstructionCannotBeApproved` and `unknownInstructionCannotBeExecutedEvenAfterSuccessfulSimulation`.

## AND-02 — A wallet response is not bound to the signed message

**Concrete cases.** After an otherwise valid unsigned vote passes the verifier:

1. Have an in-memory wallet channel authorize the expected public key, then return 64 bytes of `01` from `signAndSend`. The bridge returns `SignOutcome.Sent`; it never performs Ed25519 verification.
2. More materially, return a valid, already-confirmed signature `S_old` for an unrelated message or signer. `confirmSignature(S_old, ...)` accepts its confirmed status, without fetching or matching the transaction message. Even if the following proposal read still says Active, the submit use-case produces Confirmed and the holder displays the selected action's result word.
3. For SignOnly, return the original wire message with its single signature slot replaced by 64 bytes of `01`. Message equality and the nonzero-slot check pass, producing `SignOutcome.Signed`. The current A-10 submit use-case refuses sign-only submission, so this third case is a bridge defect, not a demonstrated A-10 broadcast of an invalid signature.

**Path.** `WalletBridge.kt:88–112` obtains the exact cleared transaction and parses its message. The account grant is compared at `:121–127`, but this is not proof of possession of that key. At `:143–150`, SignAndSend checks only signature length and nonzeroness. `MwaWalletTransport.kt:320–324` returns the first MWA result. Inspection of cached clientlib 2.0.8 `MobileWalletAdapterClient$SignAndSendTransactionsFuture.processResult` shows payload-array unpacking and expected-count checking; it does not verify against a retained transaction message or public key.

`SignChainGateway.kt:489–506` treats a successful signature status as confirmation. `SignUseCases.kt:471–513` does not require a matching proposal transition; an endpoint-mismatching or failed reread is reduced to null, and an unchanged successful reread is also accepted before returning Confirmed. `SignFlowStateHolder.kt:576–586` labels the result with the requested action. On SignOnly, `WalletBridge.checkSigned` (`:188–211`) checks unchanged message bytes, signature count and preserved signatures, then checks only that the first signature is nonzero.

**Rule broken.** The expected signer and the exact checked message are not authenticated by the returned signature. An unrelated transaction can be reported as this approval or execution. This does not let a forged signature pass Solana's validators; it defeats the app's acceptance and attribution boundary.

**Smallest fix.** Verify the returned signature with Ed25519 against the cleared message and expected public key on both bridge routes before accepting the response. For SignOnly, verify every required returned signature before any submission. SignAndSend broadcasts inside the wallet before the app receives a response: local verification can protect receipt acceptance, but cannot supply the brief's literal *before-send* guarantee. That guarantee requires a locally verified SignOnly-and-submit path or an explicitly established wallet-side guarantee; an SDK shape check does not establish it. Regression sources: `bogusSignatureIsNotASentReceipt` and `bogusSignatureIsNotASignedTransaction`.

## AND-03 — Config effects are described using invented absence

**Concrete case.** Let multisig `M` have a live spending limit `L` granting member `K` 5 USDC per day. Submit a valid config proposal with `RemoveSpendingLimit(L)`. Both endpoints agree on M, the proposal and config transaction; L exists and belongs to M. The live gateway supplies the decoder a snapshot with `spendingLimits = []` regardless of chain state. Its resulting action says `0 spending limits` and `No change: L is not a spending limit of this squadron and the action fails`. The native execute builder nevertheless supplies L as a writable remaining account, and a successful real execute simulation is permitted. The decoded assertion that this action cannot take effect is false.

A security-sensitive variant is `RemoveMember(K)` while L still names K. The same empty baseline prevents the decoder from showing that the removed member keeps spending rights; removal does not revoke the limit.

**Path.** `SignChainGateway.kt:309–312` calls `decodeConfigTransaction` with `snapshotFromMultisig`. That helper sets `spendingLimits = emptyList()` at `:968`; there is no spending-limit read in this decoding path. `decode/extra/.../ConfigDecoder.kt:180–195` treats that partial snapshot as complete. For removal of L, `:293–300` declares absence and inevitable failure. For removal of K, `:233–235` adds the retained-rights warning only for entries in that fabricated list. `VerifiedChainReader.kt:427–430` accepts these actions. `SignChainGateway.kt:627–648`, `:842–864`, and `ConfigExecuteBuilder.kt:14–20` independently build the real config execute, including L, without reconciling the false description. Config acknowledgement and a successful simulation do not repair the displayed semantics.

**Rule broken.** The phone describes a config effect using state it never read, even though the signature can authorize the actual state change. A removed member's surviving authority can be concealed.

**Smallest fix.** Read the affected spending-limit accounts from both endpoints before decoding, and carry the verified state into the config decoder. Fetch named limits directly for RemoveSpendingLimit; establish a complete verified limit set for retained-rights warnings on RemoveMember. Until that evidence is available, represent the baseline as unknown and block affected signing rather than equating unqueried data with absence. Regression source: `unqueriedSpendingLimitCannotBeDeclaredNonexistent`.

## AND-04 — Bilateral trades use the wrong vault perspective

**Concrete input.** Invoke the default Percolator decoder with program `EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB`, data `0b 00 || u64le(1000000) || u64le(50000000000)`, and these ordered accounts:

| Position | Address/role | Signer | Writable |
|---|---|---|---|
| 0 | pinned DEX `6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn` | no | yes |
| 1 | pinned BTC market `4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp` | no | yes |
| 2 | long portfolio `base58(0a repeated 32 times)` | no | yes |
| 3 | locally derived Squads ephemeral signer E | yes | no |
| 4 | short portfolio `base58(0b repeated 32 times)` | no | yes |
| 5 | locally derived vault V, owning the short portfolio | yes | no |

The decoded action is `perp.open`, BTC, **long**, 1 BTC, 50000 limit price, account at position 2, with no warning. For the vault at position 5 this is a **short** trade on the portfolio at position 4. Calling the existing `PercolatorDecoder.bilateral(longPortfolio)` on the same input produces that short-side action. The pinned `packages/vectors/out/decode-percolator/ix.json` case `bilateral_open` provides the same six-account layout; existing `PercolatorDecoderTest.kt:260–290` also distinguishes the two perspectives.

**Path.** `PercolatorDecoder.kt:154–179` accepts the input, and `:170–172` selects long unconditionally when no counterparty is configured. `SignChainGateway.defaultSigningDecoderRegistry` (`:993–994`) calls the no-argument `registerPercolator()`, as does `VerifiedChainReader.kt:75–78`. Neither binds this choice to the re-derived vault. The resulting one-sided action reaches `SignRules.toSummary` (`SignUiState.kt:621–639`) and `WordingRenderer.kt:39`, which titles it as a long position. The outer payload hash binds the correct bytes but cannot detect that their financial meaning was described from the other side.

The stored-message header can mark both inner owner signers read-only (`numSigners=2`, `numWritableSigners=0`). `MessageCodec.kt:72–98` permits that header. `ExecuteBuilder.kt:42–46` derives E and `:72–75` demotes both V and E from outer signers, so this does not inherently require a second external wallet signer. Portfolio funding/ownership and program execution were not exercised; the proven result is the incorrect local decode of the supplied instruction, not an observed live fill.

**Rule broken.** A correctly verified instruction can be shown as the opposite exposure and on the wrong account. Approvals do not run the execute-simulation gate, and successful execution simulation would not fix the perspective.

**Smallest fix.** Bind bilateral decoding to the locally derived vault and verified portfolio ownership. Select its leg explicitly; represent both legs or refuse when the vault perspective is ambiguous. Use the existing contextual decoder only with independently verified context. Regression source: `bilateralShortVaultCannotBeDescribedAsLong`.

## AND-05 — Portfolio close conceals where rent goes

**Concrete input.** Percolator program as above, instruction data `13` (base64 `Ew==`), accounts `[P writable, V signer/read-only, R writable]`, with P an empty vault-owned portfolio and R an unrelated rent recipient. Change R between `base58(15 repeated 32 times)` and `base58(16 repeated 32 times)`. Both inputs return exactly the same `DecodedActionPerpAccount(close, P)` and empty flags, although the account balance is returned to a different address. This is a rent-destination disclosure defect, not a claim that a funded trading position can be closed successfully.

**Path.** `PercolatorDecoder.kt:88–102` accepts any writable position-2 recipient; its comment explicitly allows arbitrary destinations. Only position 0 survives in the action. `decode/core/.../WordingRenderer.kt:49–53` renders the closed account and the generic empty-account note, with no recipient. `SignUiState.kt:621–639` carries those actions and flags into the sign state; it does not restore the omitted instruction accounts. The actual execute uses the stored message, including R, so byte hashing and successful simulation both preserve the concealed destination.

**Rule broken.** The decoded description omits a concrete transfer effect of the transaction the wallet is asked to authorize.

**Smallest fix.** Within the current action contract, accept this known close shape only when rent returns to the locally verified expected vault; otherwise retain an unknown envelope and apply AND-01's hard stop. A later contract change can expose an explicit recipient. Regression source: `closeRentDestinationCannotDisappearFromDecodedIntent`.

## Checked and found sound

These are scoped source-trace conclusions, not runtime passes or a clean verdict for whole files containing findings.

- **Mismatch propagation:** `SolanaRpc.readVerified` compares owner, lamports, executable status and canonical base64 data for the entire requested batch; disagreement throws without returning payload. `VerifiedChainReader` propagates EndpointMismatch, and preparation creates a non-acknowledgeable Blocked state. `acknowledge(true)` requires Ready and cannot clear that Blocked state. The gateway's second transaction-account read is checked against the original data-hash receipt before building.
- **RPC transport and response association:** HTTPS endpoint parsing rejects userinfo/fragments and IP literals; equal provider-domain groups are refused. HTTP redirects and caches are disabled, response size is bounded, JSON-RPC ids must match, and responses preceding minContextSlot or more than 150 slots apart fail. Confirmed/finalized commitment is required for verified signing reads. Different root domains alone do not prove provider independence; actual deployment identities were not checked.
- **Account/PDA boundaries:** followed verified Multisig, Proposal and transaction owners/discriminators through local multisig/proposal/transaction derivation, index checks, vault/ephemeral bump validation and execute construction. Lookup-table owners/layouts and indices are checked, and table reads use both endpoints. Outer packet size, canonical message re-encoding, static-key uniqueness and single connected signer are checked by the sign verifier. Zero/one/two-table ordering was compared across stored-message decompilation and execute construction; no new execution/vector result is claimed.
- **Byte ownership from check to request:** snapshots copy raw account and payload bytes; base64 prepared transactions are strings; verifier Pass and ClearedRelease defensively copy transaction arrays. The bridge sends the verifier's returned bytes, not a later RPC rebuild. For SignOnly, returned message equality and preservation of pre-existing signatures are checked; cryptographic authentication remains AND-02.
- **Wallet session boundaries:** the bridge mutex excludes overlapping associations; each sign call opens a fresh association and makes one signing call with one transaction. Reauthorization checks the expected public key before that call. MWA transport closes its association in NonCancellable cleanup, including cancellation/error paths. Private keys are not represented by these interfaces or stored by AuthorizationStore; persisted material is a public account and wallet authorization token. This does not verify Seed Vault's implementation.
- **Known decoder checks:** traced core instruction consumption, unsigned amounts, strict boolean/option tags, invalid-enum fallbacks and trailing-byte rejection. Token approvals/delegates, set-authority and close-account produce danger flags; System assign/allocate expose takeover effects; unsupported loader/stake/vote changes remain unknown rather than ordinary transfers. Jupiter Perps validates pinned addresses, request/position derivation, enums and optional fields. Jupiter swap validates exact-in layouts, recipient ATA, zero fees, route shares and exact floored minimum output. These unknown fallbacks still require AND-01. CPI effects outside these declared layouts are not certified.
- **Arithmetic and execution gates:** followed u64/decimal handling through BigInteger and decimal strings, including 255 decimals and values above signed Long. Swap minimum output uses explicit integer floor; display preserves significant digits. u32 time locks and account timestamps are range-checked in the verified reader before the sign-state millisecond arithmetic. Execute requires confirmed simulation and blocks reported errors; countdown expiry starts fresh preparation instead of unlocking directly. ApproveAndExecute is refused for nonzero time locks. Compute sizing changes the budget after the probe simulation; this trace establishes a simulation gate, not runtime success of the final resized transaction.
- **Retry, cancellation and process state:** action changes/retries clear the ready context and prepare again. Generation checks discard old preparation results; cancellation is rethrown across preparation and wallet operations. Hold completion synchronously locks state against a second submit. SignUiState/readyContext and VerifiedEvidenceStore are process-local; pending-link persistence contains a URI/source/time, not a prepared transaction or completed hold. The app lock starts locked per process and uses platform presence; hardware/lifecycle behavior was not tested.
- **Links/push/read projections:** traced AppLinks/PushIntents parsing through canonical multisig/index routing, LinkResolver and the proposal repository's verified chain read. Push title/body/event type do not become instruction data, amounts, execution eligibility or PreparedTx. Pending links reparse on restoration. Telegram/device-registration clients update notification settings, not wallet transactions. Live repositories obtain proposal content from VerifiedChainReader; server APIs supply read projections. Sign summaries take decoded actions from the verified snapshot; optional projection warnings can add advisory context but cannot replace those actions or clear endpoint/simulation blocks.

## Not reviewed

- No Gradle/Kotlin test execution, Android build, device UI or Seed Vault/MWA end-to-end run. There is no sign screen on this branch; conclusions concern the state machine and its data. The seven proposed regressions need compilation and execution in the existing Android unit-test setup after this review. Their expected failures are source-derived.
- No real endpoint configuration, DNS ownership, provider independence, live slot/commitment honesty or live Squads/venue execution was checked; the brief prohibits network traffic. Two agreeing endpoints can still be dishonest together. The domain grouping check is not an attestation of independent operation.
- No re-audit of Solana, Squads, Jupiter or Percolator deployed program binaries, upgrade authorities, or all downstream CPI implementations. In particular, Token-2022 extension/transfer-hook effects and arbitrary aggregator downstream programs were not proven equivalent to displayed net transfers. Local parsers and signing integration were reviewed; fixture agreement is not such a proof.
- No full audit of MWA/clientlib, Android framework, biometric provider or wallet implementations. Local MWA bytecode inspection was limited to the signature-response acceptance question. Wallet package certificates, physical-device return routing and process-kill behavior require an instrumented device test.
- Generated model serialization/schema machinery was inspected where used by these boundaries, not independently re-derived for every generated model. Post-execution keeper settlement/fill attribution, server intelligence accuracy, notification delivery and backend authorization were checked for paths back into signing, not audited as separate product guarantees.

Handoff: the review's primary deliverable is this report; the independent deliverable is the seven regression sources and their integration note under `/tmp/claude-1000/opensquadron-review/qa03b/`. No build, lease or background job is active. The next executable step is an authorized Android-unit-test run of those regressions, followed by owner fixes for AND-01 through AND-05; this review changes no implementation. The stricter unknown-instruction requirement is stated explicitly in AND-01 for the owners to preserve when fixing the flow.

COUNTS block=1 high=3 medium=1 low=0

## Fix round 1

Baseline red run before production fixes (`5f51aaf` + `Qa03bRegressionTest.kt` only): `ANDROID-GATE FAIL chaincore=619/619 app=OK apptests=FAIL:68/75` (all 7 `Qa03bRegressionTest` methods failed).
Verification after fix (`efcb8be`): `ANDROID-GATE PASS chaincore=621/621 app=OK apptests=82/82 duration=189` (`QA02-KOTLIN-DIFF cases=667 ... mismatches=0`); workspace `npm run typecheck` and `npm test` exited `0`.

- **AND-01 (Block) — commit `efcb8be`**
  - **Fix:** Added non-acknowledgeable `SignBlock.IncompleteDecode` and `SignRules.hasIncompleteDecode` in `SignUiState.kt`, blocking `Approve`, `Execute`, and `ApproveAndExecute` whenever `DecodedActionUnknown` or `RiskCode.V_UNKNOWN_PROGRAM` is present, with defense-in-depth enforcement in `SignFlowStateHolder.acknowledge`, `canStartOrAdvanceHold`, `applyPrepareOutcome`, `PrepareSignUseCase.execute`, and `SubmitSignedActionUseCase.execute` (before and after freshness refresh). Raw unknown instruction details stay visible for inspection, and `Reject`/`Cancel` remain available as defensive votes.
  - **Tests:** `Qa03bRegressionTest.unknownInstructionCannotBeApproved`, `Qa03bRegressionTest.unknownInstructionCannotBeExecutedEvenAfterSuccessfulSimulation`, `SignFlowStateHolderTest.unknownInstructionHardBlocksApproveExecuteAndApproveAndExecuteButAllowsDefensiveVotes`.
  - **Decisions / notes:** Followed the proposed fix. Checked the web signing flow (`apps/web/src/features/sign/**`, `packages/txcheck`): web has the same defect (`apps/web/src/features/sign/model.ts:80-119`, `model.ts:205-211`, `SignSheet.tsx:71,266,317,330`, `useSignFlow.ts:96-135,146-180`, `packages/txcheck/src/verify.ts:281-616`; `apps/web/src/features/sign/engine.test.ts:337` expects `UNKNOWN_PROGRAM` to require acknowledgement). Web was not edited (outside owned paths) and is reported for follow-up.

- **AND-02 (High) — commit `efcb8be`**
  - **Fix:** Added pure-Kotlin RFC 8032 `Ed25519.verify` (`Ed25519.kt`, canonical `S < L`, canonical `A`/`R`, rejects low-order/identity keys). Extended `TransactionWire` to extract all required static signer keys; updated `WalletBridge` to verify the returned signature against `(connectedKey, clearedMessage)` on `SignAndSend` (returning `SignOutcome.Unsettled` on failure) and to verify every required signature slot against its signer key plus packet size, unchanged message bytes, slot count, fee payer, and preserved signatures on `SignOnly`. Tightened `MwaWalletTransport` to require exact count `1` on returned signatures and signed payloads. Added `SolanaRpc.sendTransaction` (`encoding=base64`, `maxRetries=0`) and `SignChainGateway.sendSignedTransaction`, wired `SubmitSignedActionUseCase` to re-verify signed bytes locally before broadcast and match the RPC-returned signature, and updated `SignFlowStateHolder.live` (`signRoute = null`) to default to `SignRoute.SignOnly` whenever the wallet advertises `capabilities.signTransactions == true`, falling back to `SignRoute.SignAndSend` only when `solana:signTransactions` is unavailable.
  - **Tests:** `Qa03bRegressionTest.bogusSignatureIsNotASentReceipt`, `Qa03bRegressionTest.bogusSignatureIsNotASignedTransaction`, `WalletSupportTest.ed25519VerifiesRfc8032VectorsAndRejectsTamperedMalleatedOrLowOrderInputs`, `WalletBridgeTest.signOnlyVerifiesResponseBeforeReturningSignedBytes`, `WalletBridgeTest.failuresAndTimeoutsMapCleanlyAndNeverOverlap`, `MwaWalletTransportTest.mwaRejectsMissingOrExtraSignaturesAndPayloads`, `SignFlowStateHolderTest.signAndSendUnrelatedSignatureNeverConfirmsAndSignOnlyVerifiesBeforeSend`, `SignLivePipelineTest.liveSignOnlyVerifiesSignatureBeforeSendAndBlocksBogusWalletResponse`, `RpcTest.readVerifiedProgramAccountsComparesBothProvidersAndSendTransactionUsesNoRetries`.
  - **Decisions / notes:** Used pure-Kotlin RFC 8032 verification rather than JCA `Signature.getInstance("Ed25519")` because `minSdk = 26` lacks a platform Ed25519 provider on Android API 26–32. Retained `SignRoute.SignAndSend` solely as a capability fallback when a wallet omits `solana:signTransactions`; on that fallback, Ed25519 protects receipt acceptance, while literal before-send verification holds on the default `SignOnly` path.

- **AND-03 (High) — commit `efcb8be`**
  - **Fix:** Added `SpendingLimitBaseline { Verified, Unknown }` defaulting to `Unknown` on `ConfigContext` (`ConfigDecoder.kt`). Under `Unknown`, `RemoveSpendingLimit` describes an unknown effect (never `"No change:"` or `"the action fails"`), `RemoveMember` warns that retained spending rights are unknown, `AddSpendingLimit` omits fabricated limit counts, and `decodeConfigProposal`/`decodeConfigTransaction` emit `RiskCode.V_UNKNOWN_PROGRAM` (`reason = "unverifiedSpendingLimitBaseline"`) so `AND-01` blocks signing. Added two-endpoint `SolanaRpc.readVerifiedProgramAccounts` and updated `VerifiedChainReader` and `LiveSignChainGateway` (`VerifiedConfigTransactionDecoder`) to verify spending limits across both endpoints instead of supplying `spendingLimits = emptyList()`, propagating `EndpointMismatch` on disagreement and falling back to `Unknown` + hard block if enumeration fails.
  - **Tests:** `Qa03bRegressionTest.unqueriedSpendingLimitCannotBeDeclaredNonexistent`, `ConfigDecoderTest.unverified spending-limit baseline shows unknown effect and raises incomplete flag`, `SignLivePipelineTest.liveConfigProposalVerifiesSpendingLimitsAcrossEndpointsAndBlocksWhenBaselineUnverified`, `RpcTest.readVerifiedProgramAccountsComparesBothProvidersAndSendTransactionUsesNoRetries`.
  - **Decisions / notes:** Verified the full spending-limit set across both endpoints via `readVerifiedProgramAccounts` + `readVerifiedChunks` (satisfying both `RemoveSpendingLimit` existence and `RemoveMember` retained-rights completeness in one path) and failed closed to `Unknown` + `V_UNKNOWN_PROGRAM` when unavailable. In `Qa03bRegressionTest.unqueriedSpendingLimitCannotBeDeclaredNonexistent`, added the Kotlin named parameter `spendingLimit = key(31)` required because `op` is parameter 0 of `ConfigActionRemoveSpendingLimit`.

- **AND-04 (High) — commit `efcb8be`**
  - **Fix:** Extended `DecodeContext` (`DecoderRegistry.kt`) with `vault`, `percolatorPortfolioOwners`, and `requireVerifiedPortfolioOwners`. Updated `PercolatorDecoder` (`OP_TRADE`) to fail closed (`null` -> `DecodedActionUnknown` + `V_UNKNOWN_PROGRAM`) when neither `context.vault` nor an explicit bilateral counterparty uniquely identifies one leg, when both legs share a portfolio or owner, or when verified portfolio ownership does not match. Added `PercolatorDecoder.parsePortfolioOwner` and updated `VerifiedChainReader.assembleProposal` to derive the vault PDA locally, read referenced Percolator portfolios from both endpoints (propagating `EndpointMismatch`), track in-transaction `OP_INIT_PORTFOLIO` creations, and pass verified ownership into `DecodeContext`.
  - **Tests:** `Qa03bRegressionTest.bilateralShortVaultCannotBeDescribedAsLong`, `PercolatorDecoderTest.bilateral vault perspective selects vault leg and enforces verified portfolio ownership`, `SignLivePipelineTest.livePercolatorBilateralAndCloseRespectVaultPerspectivePortfolioOwnershipAndRentRecipient`.
  - **Decisions / notes:** Context-free `PercolatorDecoder.decode(ix)` now refuses bilateral `OP_TRADE` (`null`) rather than assuming the long leg. Adapted `Qa03bRegressionTest.bilateralShortVaultCannotBeDescribedAsLong` to assert both context-free refusal and vault-bound short-side decoding (`DecodeContext(vault = vault.value)`). Three frozen vector cases in `packages/vectors/out/decode-percolator/ix.json` (`bilateral_open`, `bilateral_close`, `bilateral_precision`) change to `unknown` without vault context and need a change request to align TypeScript (`packages/decode/src/core/percolator.ts`), Swift (`apps/ios/ChainCore/Sources/Decode/PercolatorDecoder.swift`), and those vectors. `tools/proof/diff` is unaffected (`667` cases, `0` mismatches).

- **AND-05 (Medium) — commit `efcb8be`**
  - **Fix:** Updated `PercolatorDecoder` (`OP_CLOSE_ACCOUNT`) to accept `DecodedActionPerpAccount(V_close, portfolio)` only when `recipient == authority` (supporting both raw `(signer=true, writable=false)+(signer=false, writable=true)` and compiled `StoredMessage`-merged `(signer=true, writable=true)+(signer=true, writable=true)` privilege pairs) and, when `context.vault` is present, requiring `authority == recipient == vault` plus matching verified portfolio ownership. Any third-party rent recipient returns `null`, preserving `DecodedActionUnknown` with `accounts[2]` intact and `RiskCode.V_UNKNOWN_PROGRAM` so `AND-01` blocks signing.
  - **Tests:** `Qa03bRegressionTest.closeRentDestinationCannotDisappearFromDecodedIntent`, `PercolatorDecoderTest.close account requires rent to authority and expected vault and preserves third-party recipients`, `SignLivePipelineTest.livePercolatorBilateralAndCloseRespectVaultPerspectivePortfolioOwnershipAndRentRecipient`.
  - **Decisions / notes:** Followed the proposed fix within the frozen `DecodedActionPerpAccount` schema (`packages/contracts/schema/core/DecodedAction.json` has `additionalProperties: false` and no `recipient` field); adding an optional `recipient` field is filed as a contract change request. Adapted `Qa03bRegressionTest.closeRentDestinationCannotDisappearFromDecodedIntent` to decode through `DecoderRegistry` so distinct third-party rent destinations remain distinguishable in `DecodedActionUnknown.accounts[2]` and emit `V_UNKNOWN_PROGRAM`. One frozen vector case (`packages/vectors/out/decode-percolator/ix.json`: `close_to_other_recipient`) changes to `unknown` (matching `packages/venue-percolator/src/write/decode.ts:21`) and requires alignment across TypeScript, Swift, and vectors.

## Second pass

Baseline: branch `task/FIX-QA03B`, head `9c68036` (fix commits `efcb8be`, `9c68036` over `5f51aaf`). This pass is based on reading the source and the test sources only. Gradle, Kotlin, wallet, RPC and network were not run. The fix round's gate line (`ANDROID-GATE PASS chaincore=621/621 app=OK apptests=82/82`) is taken as reported, not reproduced. Two proposed regression methods are in `/tmp/claude-1000/opensquadron-review/qa03b-pass2/Qa03bPass2Test.kt` (SHA-256 `d116007c1f03945dce7e31b83a8d4b3b23382bf5ef26c4110e6feabe54453310`). They are uncompiled and unrun.

| Finding | Verdict | What is left |
|---|---|---|
| AND-01 | Fixed correctly (Android) | Nothing on Android. The web has the same defect (ruling c); it is not counted below. |
| AND-02 | Fixed partly | Signature binding is correct on both routes, and SignOnly verifies before sending. The SignAndSend fallback is still chosen for Approve, Execute and ApproveAndExecute whenever the stored capability lacks `solana:signTransactions` (`SignUseCases.kt:338-342`); in that case the wallet broadcasts before any check. See ruling a. Open: Medium. |
| AND-03 | Fixed correctly | Nothing that is a security issue. If either provider refuses `getProgramAccounts`, member removal and spending-limit changes are hard-blocked (fail closed). That costs availability, not safety. |
| AND-04 | Fixed partly | The vault's leg is now chosen from the derived vault and verified ownership. Two gaps remain. (1) The counterparty leg is never shown. (2) A counterparty owned by a squadron-controlled key is not treated as ambiguous; the fix round's own case (long owner = this transaction's ephemeral signer, `Qa03bRegressionTest.kt:95-111`) decodes as a plain "short". TypeScript and Swift still decode as long (ruling b). Open on Android: Low. |
| AND-05 | Fixed correctly | A third-party rent recipient now fails closed to unknown plus `UNKNOWN_PROGRAM`, so AND-01 blocks it. Showing an explicit recipient waits on the contract change (ruling b). |

### Trace of the fixes

- **AND-01.** `SignRules.blockFor` returns `IncompleteDecode` for Approve (`SignUiState.kt:453-455`), Execute (`:500-502`, before the time-lock branch) and ApproveAndExecute (`:559-561`). The predicate `hasIncompleteDecode` (`:571-573`) is true for any `DecodedActionUnknown` or any `V_UNKNOWN_PROGRAM` flag in the device-verified snapshot. It ignores the projection, so a server cannot clear it. The same predicate is re-checked at:
  - `PrepareSignUseCase` on Pass (`SignUseCases.kt:190-208`);
  - `SubmitSignedActionUseCase` before and after the freshness refresh (`:273-279`, `:309-315`);
  - `applyPrepareOutcome`, `acknowledge` and `canStartOrAdvanceHold` (`SignFlowStateHolder.kt`).

  Every route into unknown output carries one of the two markers:
  - `DecoderRegistry.decode` turns a null result, an empty result or a thrown decoder into Unknown plus `UNKNOWN_PROGRAM` (`DecoderRegistry.kt:35-46`);
  - a config transaction with no decoder gets `UNKNOWN_PROGRAM` (`VerifiedChainReader.kt:462-475`);
  - an unverified spending-limit baseline gets `UNKNOWN_PROGRAM` (`ConfigDecoder.kt`, `unverifiedBaselineFlags`).

  No path to Ready bypasses the check.
- **AND-02.**
  - `Ed25519.kt` is RFC 8032 cofactorless verification:
    - it rejects non-canonical `S` and `y`;
    - point decoding handles x=0 with the sign bit set and the sqrt(-1) branch;
    - addition uses the unified a=-1 extended formulas, which also cover doubling;
    - comparison is projective;
    - it rejects small-order `A`. It does not reject small-order `R`. A valid signature with small-order `R` cannot be produced without the key, and the cluster would refuse it, so this is not exploitable.
  - Key and message:
    - SignAndSend verifies against `authorization.account.publicKey` (`WalletBridge.kt:139-142`). That key equals the cleared fee payer (`:99`), and the message is `wire.message`, the cleared bytes.
    - SignOnly checks that the message is unchanged, the slot count is the same, the fee payer is unchanged and existing signatures are preserved. It then verifies every slot: slot 0 against the connected key and the others against the message's own signer keys (`:200-233`).
    - The use case re-verifies against `preparedTx.txB64` and checks that the RPC returns the same signature before confirming (`SignUseCases.kt:362-406`, `:512-536`).
  - A signature from the wrong key or over a different message is refused on both routes. `WalletBridgeTest.kt:523-551` covers wrong key and wrong message with real JCA Ed25519 key pairs, and `:411-418` covers a wrong-key SignOnly response.
- **AND-03.** For config proposals, `loadConfigSpendingLimits` reads the complete limit set: `readVerifiedProgramAccounts` (both endpoints, union of keys, full account equality, gap of at most 150 slots, `SolanaRpc.kt`), then `readVerifiedChunks`. A mismatch becomes `EndpointMismatch`. A transport, response or protocol error becomes `Unknown` plus a hard block. Decoding with `Verified` alone reproduces the old "No change" wording, and only from verified absence.
- **AND-04 / AND-05.**
  - `VerifiedChainReader.kt:390-399` derives the vault locally and builds the context with `requireVerifiedPortfolioOwners = true`.
  - Ownership comes from two-endpoint reads of every op-11 and op-19 portfolio (`:596-665`). A portfolio absent on chain is accepted only through an op-5 initialisation in the same message.
  - Op 11 refuses when the portfolios are the same, when a verified owner disagrees, when there is no vault, or when the vault owns neither or both legs (`PercolatorDecoder.kt:211-246`).
  - Op 19 refuses unless the recipient is the authority, and with vault context unless authority = recipient = vault and the verified owner is the vault (`:112-143`).

### Regression tests added by the fix round

Verdicts below reason from the source of `5f51aaf` against `9c68036`; none of these tests was run in this pass.

- `unknownInstructionCannotBeApproved`, `unknownInstructionCannotBeExecutedEvenAfterSuccessfulSimulation` (`Qa03bRegressionTest.kt:46-55`): fail on old code (`blockFor` returned null) and pass on new code for the right reason (Unknown in the snapshot gives `IncompleteDecode`). The second test's name overstates it: it never runs a simulation, but `blockFor` runs before the simulation gate, so the claim holds. `SignFlowStateHolderTest` adds the end-to-end versions (holder, ApproveAndExecute, Execute after simulation, manual submit). Each asserts `wallet.sessionCount == 0`.
- `bogusSignatureIsNotASentReceipt`, `bogusSignatureIsNotASignedTransaction` (`:82-90`): fail on old code (Sent/Signed) and pass on new code because Ed25519 rejects 64 bytes of `01`. The assertions are negative only ("not Sent", "not Signed"), so they would also pass if an unrelated refusal occurred. The positive controls and the wrong-key and wrong-message cases are in `WalletBridgeTest` with real key pairs, so the cryptographic claim is covered there and not here.
- `bilateralShortVaultCannotBeDescribedAsLong` (`:92-112`): fails on old code (the context-free decode was non-null and long, and context was ignored) and passes on new code for the right reason. It does not set `requireVerifiedPortfolioOwners`; the ownership path is covered by `PercolatorDecoderTest` and `SignLivePipelineTest`. The test also records the gap in AND-04 (1) and (2): an ephemeral-owned counterparty is accepted silently.
- `closeRentDestinationCannotDisappearFromDecodedIntent` (`:114-125`): fails on old code (identical `PerpAccount`) and passes on new code for the right reason (Unknown keeps `accounts[2]`, plus `UNKNOWN_PROGRAM`).
- `unqueriedSpendingLimitCannotBeDeclaredNonexistent` (`:127-132`): fails on old code and passes on new code because the default `ConfigContext` is now `Unknown`. It checks only the decoder default; the live wiring is checked by `SignLivePipelineTest.liveConfigProposalVerifies...`.
- Tests changed or removed:
  - `SignFlowStateHolderTest` dropped two cases that let `UNKNOWN_PROGRAM` pass after an acknowledgement. Dropping them is correct; the hard-block test replaces them.
  - `ConfigDecoderTest` existing cases now pass `SpendingLimitBaseline.Verified` explicitly. Their wording expectations are unchanged.
  - `PercolatorDecoderTest` overrides the frozen vector expectations for `close_to_other_recipient`, which it asserts as unknown. It drops that case from the mutation sweeps and decodes op-11 vectors with `vault = longOwner` injected. These are deliberate divergences from `packages/vectors`, not silent loosening, but the vector file now disagrees with Kotlin (ruling b).
  - Fake signatures in the wallet tests were replaced by real Ed25519 signatures. That makes them stricter.

### New findings

| Id | Severity | File and line | Defect |
|---|---|---|---|
| AND-06 | Low | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignUseCases.kt:383-413`, `SignChainGateway.kt:507-518`, `SignFlowStateHolder.kt:293-296` | On the SignOnly route the app's own broadcast runs while the phase is still `Wallet`, and a failure that may come after delivery is reported as "Not sent" with `unsettled = false`. |

**AND-06. Case.**
1. A wallet that offers `solana:signTransactions` returns a correctly signed approve.
2. `verifySignedBytesBeforeSend` passes and `gateway.sendSignedTransaction` (`SignUseCases.kt:383`) posts it.
3. The HTTP read times out after the request was written. `LiveSignChainGateway` maps every exception to `SendResult.Failure` (`SignChainGateway.kt:515-516`).
4. The use case returns `Failed("Not sent", retryable = true, unsettled = false, signature = null)` (`SignUseCases.kt:408-413`).
5. Alternatively, the person presses Back during the same window. `SubmitProgress.Sending` is emitted only after the RPC answers (`:405`), so the phase is still `SignPhase.Wallet` (set at `:337`, `SignFlowStateHolder.kt:536-541`). `retry()` cancels the job (`:293-296`), `runInterruptible` interrupts the in-flight post, and preparation restarts.
6. In both cases a fresh read taken before the first transaction lands is Ready again. A second wallet session signs a second transaction for the same action, while the first can still land. The screen said "Not sent".

Squads refuses the duplicate approve or execute, so nothing executes twice. The defects are a false "Not sent" and a second signature requested for an action that may already be done.

**Smallest fix.**
- Take the signature from the verified bytes and emit `SubmitProgress.Sending(expectedSig)` before calling `sendSignedTransaction`, so `retry()` is ignored during the broadcast.
- Treat only an explicit JSON-RPC preflight error as "Not sent".
- Map transport errors and unparsed failures to `Failed(headline = "Check proposal", unsettled = true, signature = expectedSig)` and call `confirmSignature(expectedSig, ...)` before allowing a retry.

Regression source: `appBroadcastWindowIsSendingAndAmbiguousFailureIsUnsettled` in `/tmp/claude-1000/opensquadron-review/qa03b-pass2/Qa03bPass2Test.kt` (not run).

Other regression checks with no defect found:
- `TransactionWire.parse` is stricter: canonical short-vec, and `keyCount >= requiredSignatures`.
- MWA results now require exactly one signature or payload.
- Every new error path returns before `walletBridge.sign` or after it, never into a second wallet call.
- The new state is process-local except the persisted `signTransactions` boolean, which is ruling a.
- Cancellation is rethrown on every new suspend path.
- No assertion was weakened apart from the vector divergences listed above.

### Rulings on the three open points

**a. SignAndSend fallback (AND-02).**
- It is reachable for Approve, Execute and ApproveAndExecute. `SignFlowStateHolder.live` passes `signRoute = null`, and `SubmitSignedActionUseCase` resolves null to SignAndSend whenever `walletBridge.authorization?.capabilities?.signTransactions != true` (`SignUseCases.kt:338-342`), whatever the action. Any MWA 2.0 wallet that does not list the optional `solana:signTransactions` therefore broadcasts the approval or execute itself.
- The route is chosen from the capability persisted at the last connect (`AuthorizationStore.kt:51`), not from the session in which the signing happens. The bridge re-reads capabilities at `WalletBridge.kt:120` but only to refuse SignOnly.
- With that route the app can only detect a substituted or modified transaction after it is on the network (`Unsettled` at `WalletBridge.kt:145`). It cannot stop it.
- Smallest safe rule: Approve, Execute and ApproveAndExecute use SignOnly only. The route is decided inside the association from the live `capabilities()` result. A wallet without `signTransactions` gets `Unsupported` ("this wallet cannot be used to approve or execute") before `signAndSend` is called. No fallback.
- Reject and Cancel may keep SignAndSend, since they move nothing. If they do, they keep the existing after-the-fact checks:
  - Ed25519 against (connected key, cleared message);
  - on mismatch, `Unsettled`, not retryable, and forget the session's authorization;
  - confirmation only by that verified signature.

Regression source: `approveNeverFallsBackToWalletBroadcastWhenSignOnlyIsMissing` (not run).

**b. One Percolator behaviour for Kotlin, TypeScript and Swift (AND-04, AND-05).**

Decoder input: the instruction plus a context with these fields:
- `vault` (the locally derived vault of the proposal, or null);
- `portfolioOwners` (portfolio to owner, read from both endpoints, or set by an op-5 init earlier in the same message);
- `squadronKeys` (every vault PDA of the multisig and every ephemeral signer PDA of this transaction that appears in the message);
- `requireVerifiedOwners` (true on every signing and verified-read path).

Op 11 (bilateral, 18 bytes, the current 6-account shape) decodes only when all of these hold:
1. `longPortfolio != shortPortfolio` and `longOwner != shortOwner`.
2. For each leg, the verified owner equals the listed owner. If the owner is missing and `requireVerifiedOwners` is set, refuse.
3. `vault` is non-null and equals exactly one of `longOwner` and `shortOwner`.
4. The other leg's owner is not in `squadronKeys`. Otherwise the squadron is on both sides, and the vault-leg exposure is not its net effect.

The output is the vault's leg: `side` = that leg's side and `account` = the vault's portfolio. It also carries the counterparty as `counterparty: {account, owner}`, which needs an additive optional field on `perp.open` and `perp.close` (contract change). Until that field exists, all three decoders emit only the vault leg; this is Kotlin's behaviour at `9c68036` plus condition 4. In every other case the result is null, which becomes unknown plus `UNKNOWN_PROGRAM` and hard-blocks under AND-01. No decoder may fall back to "long".

Op 19 (close, 1 byte, 3 accounts, portfolio writable, authority signer) decodes only when all of these hold:
- the authority equals `vault`;
- the verified portfolio owner equals `vault`.

The action shows the recipient as `recipient: Address` on `perp.account` with op `close` (contract change). A recipient other than the vault is shown and needs the acknowledgement. Until the field exists, any recipient other than the authority (= vault) is unknown, as Kotlin does now.

Changes needed:
- TypeScript: `packages/decode/src/core/percolator.ts:40-44` (accepts any recipient) and `:57-64` (always long); `packages/venue-percolator/src/write/decode.ts:21` (no vault check) and `:28-32` (always long).
- Swift: `apps/ios/ChainCore/Sources/Decode/PercolatorDecoder.swift:97` (close) and `:204-207` (defaults to long).

Vectors (`packages/vectors/out/decode-percolator/ix.json`):
- Replace the global `"bilateralView": "longPortfolio"` with a per-case `context` of `{vault, portfolioOwners, requireVerifiedOwners: true}`.
- `bilateral_open`, `bilateral_close`, `bilateral_precision`: set context `vault = longOwner` and `portfolioOwners = {longPortfolio: longOwner, shortPortfolio: shortOwner}`. Expected stays as now (long, `longPortfolio`), plus `counterparty: {account: shortPortfolio, owner: shortOwner}` once the contract has the field.
- Add these cases:

  | Case | Context | Expected |
  |---|---|---|
  | `bilateral_open_short_vault` | `vault = shortOwner` | short, `shortPortfolio` |
  | `bilateral_no_vault` | `vault = null` | `unknown` |
  | `bilateral_vault_neither` | vault owns neither leg | `unknown` |
  | `bilateral_owner_unverified` | `portfolioOwners = {}` | `unknown` |
  | `bilateral_squadron_counterparty` | other owner in `squadronKeys` | `unknown` |

- `close_to_owner`: set context `vault = authority` and owners `{account: authority}`. Expected `perp.account close`, plus `recipient = authority` after the contract change.
- `close_to_other_recipient`: expected `unknown` until the contract change; after it, `perp.account close` with `recipient = DzHZFEr6TLztr7EsqJLNSadpMvrkWQyFTy3hSSC8WdoZ`.
- Kotlin's test overrides (`PercolatorDecoderTest`, `contextForCase` and the `close_to_other_recipient` special case) are then removed in favour of the vector contexts.

**c. Web sign flow (AND-01 on web): confirmed.**
- `apps/web/src/features/sign/model.ts:80-119` (`blockFor`) has no check for an unknown action or for `UNKNOWN_PROGRAM` on approve, execute or approveAndExecute.
- `model.ts:205-211` (`needsAck`) turns the danger flag into a checkbox. `SignSheet.tsx:71` disables the hold only while `needs && !acknowledged`.
- `useSignFlow.ts:96` is the only eligibility gate before `engine.prepare`, and `useSignFlow.ts:119` (`checkBeforeWallet`) then passes.
- `engine.test.ts:347` asserts `needsAck("approve", r) === true` for an unknown Percolator instruction.

Concrete case: a vault transaction whose only instruction is a Percolator op-23 matcher trade (the `engine.test.ts:337` fixture), active, member not yet approved. It reaches `ready`. After the checkbox and the hold, `signTransaction` opens.

`packages/txcheck` does not decide this and does not need to change:
- `verifyPrepared(prepared, key, intent, options)` (`packages/txcheck/src/verify.ts:637-643`) takes no decoded actions; `VerifyOptions` (`packages/contracts/src/core/txcheck.ts:161-172`) has no such field.
- What txcheck guarantees is that the signed vote or execute targets the transaction account whose payload hashes to the payload the sheet decoded (`verify.ts:222-231`, `payloadIs` at `:233-236`).

So the web can refuse in its own code by adding a closed block in `model.ts` `blockFor` for approve, execute and approveAndExecute when `read.actions` has kind `unknown` or `read.flags` has `UNKNOWN_PROGRAM`. Mirror it in `useSignFlow.ts` `confirm` before `signTransaction`, and change `engine.test.ts:347` to expect the block. No change to the frozen package is needed.

COUNTS2 block=0 high=0 medium=1 low=2

## Fix round 2

Baseline red run before production fixes (`25719b6` + the two pass-2 regression methods in `SignFlowStateHolderTest.kt` only): `ANDROID-GATE FAIL chaincore=621/621 app=OK apptests=FAIL:82/84 duration=232` (both `approveNeverFallsBackToWalletBroadcastWhenSignOnlyIsMissing` and `appBroadcastWindowIsSendingAndAmbiguousFailureIsUnsettled` failed; all other tests passed).
Verification after fix: `ANDROID-GATE PASS chaincore=621/621 app=OK apptests=92/92 duration=102`; workspace `npm run typecheck`, `npm test`, and guards (`text-gate`, `secret-scan`, `check-frozen`, `check-boundaries`) all exited `0`.

- **AND-02 (Medium, ruling a)**
  - **Fix:** Enforced sign-only (`SignRoute.SignOnly`, `signTransactions`) exclusively for `Approve`, `Execute`, and `ApproveAndExecute` (`SignFlowAction.requiresSignOnly` in `SignUiState.kt` and route selection in `SignUseCases.kt`). Removed the saved-capability pre-check in `WalletBridge.kt` and added `SignRoute.PreferSignOnly` (`WalletTypes.kt`) so route decisions are made strictly inside the live wallet association from `capabilities()`, never from persisted wallet settings. When a live wallet session does not report `solana:signTransactions` for `Approve`, `Execute`, or `ApproveAndExecute`, `WalletBridge.sign` returns `SignOutcome.Unsupported(signOnlyUnavailable = true)` before creating a `Release` or calling any signing method, mapped to non-acknowledgeable `SignBlock.WalletCannotSignOnly` (`"This wallet cannot sign without sending. Use another wallet."`). `Reject` and `Cancel` retain live-negotiated `SignAndSend` fallback with Ed25519 verification against `(connectedKey, clearedMessage)`; on signature mismatch, `WalletBridge` clears the stored authorization and returns non-retryable `SignOutcome.Unsettled`.
  - **Tests:** `SignFlowStateHolderTest.approveNeverFallsBackToWalletBroadcastWhenSignOnlyIsMissing` (failed before fix), `SignFlowStateHolderTest.and02RefusesApproveExecuteAndApproveAndExecuteFromLiveCapabilitiesAndAllowsDefensiveSignAndSend`, `SignFlowStateHolderTest.signAndSendUnrelatedSignatureNeverConfirmsAndSignOnlyVerifiesBeforeSend`, `WalletBridgeTest.signRejectsUnsupportedVersionAndMissingSignTransactionsCapability`, `WalletBridgeTest.signMapsWalletFailuresEmptySigTimeoutsAndConcurrency`, `SignLivePipelineTest.liveTwoEndpointApproveThenExecuteAfterTimeLockOverMockRpc`.

- **AND-06 (Low)**
  - **Fix:** Added durable `PendingSubmissionStore` (`PendingSubmissionStore.kt`: `PreferencesPendingSubmissionStore` using synchronous `SharedPreferences.Editor.commit()` and `KeyValuePendingSubmissionStore` over `LinkKeyValueStore`). In `SubmitSignedActionUseCase.execute`, as soon as the wallet returns a verified signature (before `gateway.sendSignedTransaction` runs), the submission is persisted to `PendingSubmissionStore` and `SubmitProgress.Sending(signature)` synchronously moves `SignFlowStateHolder` into `SignPhase.Sending(signature)` so Back (`retry()`), `dismiss()`, or a send/confirmation timeout can never turn the flow into `"Not sent"`. Added dual-endpoint `SignChainGateway.checkSignatureStatus` and updated `LiveSignChainGateway` (`SignChainGateway.kt`) to query `getSignatureStatuses` and `getBlockHeight` on both independent RPC endpoints (with a post-height signature re-check race guard), deciding strictly among `Landed`, `FailedOnChain`, `Expired`, and `Unknown` (exposed via `PendingSendOutcome` on `SignResultOutcome.Failed`). `PendingSubmissionStore` is cleared only on `Landed`, `FailedOnChain`, or `Expired`; while `Unknown` (including across process death), `SignFlowStateHolder.startPreparation` and `SubmitSignedActionUseCase.execute` reconcile against both endpoints without permitting a second wallet session for the same (or overlapping approve/execute) action.
  - **Tests:** `SignFlowStateHolderTest.appBroadcastWindowIsSendingAndAmbiguousFailureIsUnsettled` (failed before fix), `SignFlowStateHolderTest.and06BackAndTimeoutDuringBroadcastNeverBecomeNotSentAndBlockSecondWalletSession`, `SignFlowStateHolderTest.and06ExpiredByBlockHeightAndOnChainFailureDecidePendingAndUnlockRetry`, `SignFlowStateHolderTest.and06PendingSendingStateSurvivesProcessDeathAndBlocksSecondWalletSession`, `PendingSubmissionStoreTest.preferencesPendingSubmissionStoreSurvivesProcessRestartClearsAndDropsCorruptData`, `PendingSubmissionStoreTest.keyValuePendingSubmissionStoreWorksWithInMemoryAndPreferencesLinkStore`, `PendingSubmissionStoreTest.signFlowHolderSurvivesProcessDeathViaPreferencesPendingSubmissionStore`, `SignLivePipelineTest.liveDualEndpointSignatureStatusBlockHeightExpiryAndProcessRestart`.

- **Out of scope / left open:** AND-04 (Percolator bilateral counterparty / squadron-key ambiguity and cross-platform vector alignment, ruling b) and web AND-01 (ruling c) were not touched in this round.

## Third pass

Baseline: branch `task/FIX-QA03B2`, head `cec2c38` (diff `25719b6..cec2c38`, 12 files). Independent read-only review from source and test sources only; Gradle, Kotlin, wallet, RPC and network were not executed. Fix round 2's reported gate line (`ANDROID-GATE PASS chaincore=621/621 app=OK apptests=92/92`) is noted as reported, not reproduced.

| Finding | Verdict | What is left |
|---|---|---|
| AND-01 | Fixed correctly (Android) | Nothing on Android; no regression in `cec2c38`. Web AND-01 (ruling c) remains outside Android scope. |
| AND-02 | Fixed correctly (sign flow) | Ruling (a) holds across `SignFlowStateHolder` and `SubmitSignedActionUseCase`: Approve, Execute and ApproveAndExecute use live-negotiated `SignOnly` only, never `SignAndSend`, and altered payloads are rejected before send. Direct `WalletBridge.sign` boundary gap tracked as AND-11 (Low). |
| AND-03 | Fixed correctly | Nothing; unchanged in `cec2c38`. |
| AND-04 | Out of scope (open) | Unchanged in `cec2c38`; cross-platform Percolator bilateral counterparty and squadron-key ambiguity (ruling b) handled separately. Open on Android: Low. |
| AND-05 | Fixed correctly | Nothing; unchanged in `cec2c38`. |
| AND-06 | Fixed correctly (core sending state) | Verified signatures now persist before broadcast and move synchronously into `SignPhase.Sending`, preventing Back or send failures from reporting `"Not sent"`. New defects in block-height expiry, cross-member keying, history-pruning permanence and durability defaults are tracked as AND-07 through AND-10. |

### Trace of the fixes

- **AND-02 (ruling a) and altered `SignOnly` responses.**
  - *Route enforcement across the sign flow:* `SignFlowAction.requiresSignOnly` (`SignUiState.kt:95-96`) is true for `Approve`, `Execute` and `ApproveAndExecute`. `SubmitSignedActionUseCase.execute` (`SignUseCases.kt:395-400`) overrides any configured `signRoute` to `SignRoute.SignOnly` for those three actions and passes `signRoute ?: SignRoute.PreferSignOnly` for `Reject` and `Cancel`.
  - *Saved settings, cached capabilities, process death, second wallet, exception handlers:* `WalletBridge.kt` removed the saved-capability pre-check; grep across `apps/android/app/src/main` confirms `authorization.capabilities` is never read to choose a route. Inside `transport.associate`, `WalletBridge.sign` calls live `capabilities()` (`WalletBridge.kt:117`) and evaluates `effectiveRoute` (`:128-142`) strictly from that live answer. When `route == SignRoute.SignOnly` and `!capabilities.signTransactions`, it returns `SignOutcome.Unsupported(..., signOnlyUnavailable = true)` (`:130-135`) before creating `ClearedRelease` or calling any signing method; `SignUseCases.kt:539-546` maps that to non-acknowledgeable `SignBlock.WalletCannotSignOnly`. After process death, restored `PreferencesAuthorizationStore` values cannot route those three actions to `SignAndSend`. With a second wallet (via `connect` or system chooser when `walletPackage == null`), the live association re-checks the granted account (`:111-116`) and live `capabilities()` (`:117`). MWA 1.0 `LEGACY` sessions set `legacySignTransactionsFlag = true` (`MwaWalletTransport.kt:316`), which routes to `signTransactions`, never `signAndSend`. No catch block in `WalletBridge.kt:167-187`, `MwaWalletTransport.kt:189-195,339-349`, or `SignUseCases.kt:402-607` falls back to `signAndSend`. For `Reject`/`Cancel` on `SignAndSend` fallback, signature verification failure clears the stored authorization and returns non-retryable `Unsettled` (`WalletBridge.kt:148-159`). The only remaining gap is at the direct `WalletBridge.sign` API boundary (AND-11).
  - *Altered `SignOnly` responses:* `WalletBridge.checkSigned` (`WalletBridge.kt:214-248`) and `SubmitSignedActionUseCase.verifySignedBytesBeforeSend` (`SignUseCases.kt:610-634`) both parse via `TransactionWire.parse` (`TransactionWire.kt:20-49`, which takes `message = tx.copyOfRange(messageStart, tx.size)`, enforces canonical compact-u16 short-vec, `sigCount >= 1`, `requiredSignatures == sigCount`, and `keyCount >= requiredSignatures`) and compare `back.message.contentEquals(cleared.message)`. An extra instruction, a changed fee payer, a changed blockhash, an extra signer in the message header/keys, or trailing bytes all alter `back.message` and fail message equality (`WalletBridge.kt:224-226`, `SignUseCases.kt:620`); an extra signature slot without changing the message fails `requiredSignatures == sigCount` (`TransactionWire.kt:41`) and signature-count equality (`WalletBridge.kt:227-229`, `SignUseCases.kt:621`); fee payer is checked explicitly against the connected key (`WalletBridge.kt:230-232`, `SignUseCases.kt:627`); pre-existing signatures are preserved (`WalletBridge.kt:233-237`); every required signature slot must be non-empty and pass `Ed25519.verify` against its signer key (`WalletBridge.kt:238-246`, `SignUseCases.kt:628-633`). Every mismatch returns `SignOutcome.Altered` -> `Failed("Not sent", retryable = false)` (`SignUseCases.kt:580-585`) without persisting or calling `sendSignedTransaction`.

- **AND-06 and `PendingSubmissionStore.kt`.**
  - *Persisted data:* `PendingSubmission` (`PendingSubmissionStore.kt:27-40`, encoded at `:205-220`) writes only public `multisig`, `index`, `action`, `signer`, `signature`, `lastValidBlockHeight`, and `recordedAtMs` to `Context.MODE_PRIVATE` `SharedPreferences` (`AndroidManifest.xml:23` sets `android:allowBackup="false"`). No private key, wallet `authToken`, or signed transaction bytes are persisted.
  - *Write timing:* On `SignOutcome.Signed`, `SubmitSignedActionUseCase.execute` verifies bytes (`SignUseCases.kt:431`), persists `pending` (`:461`), emits `SubmitProgress.Sending(expectedSig)` (`:462`), and only then calls `gateway.sendSignedTransaction(signedBytes)` (`:465`). `PreferencesPendingSubmissionStore.writeAll` (`PendingSubmissionStore.kt:196`) flushes with synchronous `editor.commit()` (note: its boolean return value is unchecked; `SignFlowStateHolder.live` default and `PreferencesLinkStore` async `apply()` are AND-10).
  - *Clearing:* Cleared only on `SignatureCheckResult.Landed` (`SignUseCases.kt:654`), `FailedOnChain` (`:687`), `Expired` (`:699`), `ConfirmResult.Confirmed` (`:750`), `ConfirmResult.Failed` with `errStatus.err != null` (`:756`), and `ConfirmResult.Expired` (`:778`). Never cleared on `Unknown`, `TimedOut`, transport errors, or `CancellationException`.
  - *Process death windows:* Between `walletBridge.sign` and `save(pending)` (`SignUseCases.kt:400-461`), on `SignOnly` nothing has been broadcast yet, so losing the process leaves nothing in flight. Between `save(pending)` (`:461`) and `sendSignedTransaction` (`:465`), the transaction was never broadcast; after restart the pending record stays `Unknown` until block height passes `lastValidBlockHeight`, then clears as `Expired` (subject to AND-07 and AND-09).
  - *Duplicate taps and concurrent proposals:* `launchSubmission` (`SignFlowStateHolder.kt:544-556`) synchronously locks `phase = SignPhase.Wallet`, `sessionActive = true`, `dismissible = false`; `SubmitProgress.Sending` (`:569-575`) synchronously locks `SignPhase.Sending`; `retry()` ignores `SignPhase.Sending` (`:290`) and checks `findConflicting` in `SignPhase.Wallet` (`:295`); `selectAction` ignores calls while `sessionActive` (`:97`); `WalletBridge.session` mutex (`WalletBridge.kt:103`) serializes wallet associations. Multiple proposals in flight coexist in the JSON array (`PendingSubmissionStore.kt:88-202`), keyed by `(multisig, index, action)`, and `findConflicting` (`:70-83`) scopes conflicts to the same `(multisig, index)` and overlapping approve/execute actions.
  - *Different connected member after restart:* `PendingSubmission.signer` is persisted (`PendingSubmissionStore.kt:212`) and never read or checked anywhere -> **AND-08**.
  - *Permanent blocking by stale pending records:* Asymmetric RPC history pruning (archive endpoint vs pruned endpoint) locks a failed or landed transaction in `Unknown` forever -> **AND-09**; an inflated `lastValidBlockHeight` from a single buggy primary endpoint can also lock retry for months -> **AND-07**.

- **`checkSignatureStatus` and `getBlockHeight == slot` exposure.**
  - Exact lines: `SignChainGateway.kt:569-601`, `:1035-1041`, `:1050-1118`; `SolanaRpc.kt:98-99, 231-239`.
  - *Agreement check:* `SignChainGateway.kt:582-584` calls `fetchBlockHeight(primaryRpc)` and `fetchBlockHeight(secondaryRpc)` and checks only `if (primaryHeight > lastValidBlockHeight && secondaryHeight > lastValidBlockHeight)`. It does **not** check whether `primaryHeight` and `secondaryHeight` agree within a bounded gap (e.g. `<= 150` blocks).
  - *Slot sanity check:* None. `fetchBlockHeight` (`:1077-1118`) sends raw `getBlockHeight` and validates only the JSON-RPC envelope and nonnegative safe integer; `getEpochInfo` is never called and `blockHeight` is never compared against `absoluteSlot`.
  - *Behaviour on disagreement and exposure:* When only one endpoint returns `slot` (`318_000_010`) and the other returns true `blockHeight` (`295_000_010`) with an honest `lastValidBlockHeight = 295_000_150`, the `&&` at `:584` prevents premature expiry while real height `<= 295_000_150` and returns `Unknown` (`:595`). However, Android IS exposed in three concrete ways (filed as **AND-07**): (1) once the honest endpoint passes `lastValidBlockHeight`, `:584` returns `Expired` (`:593`) despite a 23M-block disagreement instead of `Unknown`; (2) if both endpoints exhibit the `getBlockHeight == slot` defect, lack of a `getEpochInfo`/slot sanity check causes immediate premature `Expired` ~150 blocks early; (3) `fetchBlockhash` (`:1035-1041`, `SolanaRpc.kt:232`) reads `lastValidBlockHeight` from `primary` alone without secondary verification, so a deflated `lastValidBlockHeight` causes immediate premature `Expired` on two honest `getBlockHeight` endpoints, and a `slot + 150` `lastValidBlockHeight` locks out retry for ~100 days.

- **Regressions and cancellation check.**
  - *Checks weakened:* None in production logic. Removing the saved-capability pre-check in `WalletBridge.kt` was required by ruling (a); `SignAndSend` verification mismatch is stricter (`store.clear()`, `retryable = false`); `SendResult.Failure` is stricter (mapped to `Unknown` rather than `"Not sent"`); `confirmSignature` is stricter (dual-endpoint instead of primary-only).
  - *Error paths continuing to wallet:* None. Every error/block/pending path in `PrepareSignUseCase`, `SubmitSignedActionUseCase` and `WalletBridge` returns without starting a wallet session.
  - *Coroutine cancelled between verify and send:* Between `walletBridge.sign` (`SignUseCases.kt:400`) and `onProgress(Sending)` (`:462`) there is no suspension point; `CancellationException` from `sendSignedTransaction` (`:466-467`) and `confirmSignature` (`:734-735`) is rethrown rather than converted to `"Not sent"`. On a multi-threaded dispatcher (such as `Dispatchers.Default`), a concurrent `retry()` arriving just before `:461` can cancel `submitJob` before `save(pending)` because `:461` does not call `currentCoroutineContext().ensureActive()`; `save(pending)` still writes the unsent record before `runInterruptible` throws `CancellationException` at `:465`. That cannot cause double-signing (the next submit reconciles it at `:306`), only an unnecessary ~60 s wait for block-height expiry.
  - *Tests loosened or deleted:* Zero tests deleted. Modified tests in `WalletBridgeTest.kt:335-394,564-606`, `SignLivePipelineTest.kt:225-239`, and `SignFlowStateHolderTest.kt:491-908,1150-1164,1268-1290` were updated for ruling (a) (moving Approve/Execute fixtures to `SignOnly`, moving `SignAndSend`-only error tests to `Reject`) and strengthened with `retryable = false`, `store.load() == null`, and live-vs-saved capability assertions.

### New tests in `cec2c38` evaluated against `25719b6`

All 10 new tests (`apptests` 82 -> 92) were traced against `25719b6` by source inspection (none executed):

- `SignFlowStateHolderTest.approveNeverFallsBackToWalletBroadcastWhenSignOnlyIsMissing` (`:1338-1354`): compiles on `25719b6` and fails for the right reason (`25719b6` routed `Approve` to `SignAndSend`, giving `signedTransactions.size == 1`). Negative-only assertion; positive and block-type assertions live in the next test.
- `SignFlowStateHolderTest.appBroadcastWindowIsSendingAndAmbiguousFailureIsUnsettled` (`:1361-1381`): compiles on `25719b6` and fails for the right reason (`25719b6` returned `"Not sent"` with `unsettled = false` and `signature = null`). Checks the post-failure outcome; mid-broadcast `SignPhase.Sending` is verified in `and06BackAndTimeout...`.
- `SignFlowStateHolderTest.and02RefusesApproveExecuteAndApproveAndExecuteFromLiveCapabilitiesAndAllowsDefensiveSignAndSend` (`:1384-1495`): references new `SignBlock.WalletCannotSignOnly` and harness fields (does not compile unmodified on `25719b6`); tests behaviour that fails on `25719b6` for the right reason across all three parts (live false with saved true fell back to `SignAndSend`; live true with saved false used saved `false`; Reject/Cancel with saved true failed instead of live fallback).
- `SignFlowStateHolderTest.and06BackAndTimeoutDuringBroadcastNeverBecomeNotSentAndBlockSecondWalletSession` (`:1498-1595`): references new `PendingSubmissionStore`/`PendingSendOutcome`/`SignatureCheckResult` (does not compile unmodified on `25719b6`); fails conceptually on `25719b6` for the right reason (phase remained `Wallet` during broadcast, Back cancelled and allowed a second wallet session, timeout returned `"Not sent"`).
- `SignFlowStateHolderTest.and06ExpiredByBlockHeightAndOnChainFailureDecidePendingAndUnlockRetry` (`:1598-1666`): references new persistence/status types; fails conceptually on `25719b6` for the right reason (`ConfirmResult.TimedOut` did not persist or gate retry on `Expired`).
- `SignFlowStateHolderTest.and06PendingSendingStateSurvivesProcessDeathAndBlocksSecondWalletSession` (`:1669-1725`): references new persistence/status types; fails conceptually on `25719b6` for the right reason (no durable sending store across restart).
- `PendingSubmissionStoreTest.preferencesPendingSubmissionStoreSurvivesProcessRestartClearsAndDropsCorruptData` (`:60-105`) and `keyValuePendingSubmissionStoreWorksWithInMemoryAndPreferencesLinkStore` (`:108-129`): unit tests for new store classes (do not exist on `25719b6`). Note: neither covers two distinct signers on the same `(multisig, index, action)` (AND-08), and the second exercises `PreferencesLinkStore` which uses async `apply()` (AND-10).
- `PendingSubmissionStoreTest.signFlowHolderSurvivesProcessDeathViaPreferencesPendingSubmissionStore` (`:132-275`): references new store/status types; fails conceptually on `25719b6` for the right reason (no durable `SharedPreferences` sending state across restart).
- `SignLivePipelineTest.liveDualEndpointSignatureStatusBlockHeightExpiryAndProcessRestart` (`:889-1077`): references new `checkSignatureStatus` and `PendingSubmissionStore`; fails conceptually on `25719b6` for the right reason (`25719b6` confirmed on primary RPC only, had no block-height expiry, and did not persist pending sends). Gap: tests only `lastValid + 5` vs `lastValid + 2` for expiry, never testing large height disagreement, `getBlockHeight == slot`, or cross-member restart.

### New findings

| Id | Severity | File and line | Defect |
|---|---|---|---|
| AND-07 | Medium | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignChainGateway.kt:582-595`, `SignChainGateway.kt:1035-1041`, `SignChainGateway.kt:1077-1118` | `checkSignatureStatus` declares `Expired` without checking that both endpoints' block heights agree or sanity-checking block height against slot (`getEpochInfo`), and trusts an unverified single-endpoint `lastValidBlockHeight`. |
| AND-08 | Medium | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/PendingSubmissionStore.kt:70-83`, `SignFlowStateHolder.kt:381-403`, `SignUseCases.kt:306-333` | `PendingSubmissionStore` ignores `PendingSubmission.signer`, attributing another member's landed approval to the currently connected member as `Confirmed` and blocking independent voters after a wallet switch. |
| AND-09 | Low | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignChainGateway.kt:574-579`, `SignChainGateway.kt:1056-1058`, `SignUseCases.kt:710-721` | Asymmetric RPC history retention (one archive endpoint returning a finalized historical failure, one pruned endpoint returning `null`) leaves a stale `PendingSubmission` in `Unknown` permanently, blocking retry forever. |
| AND-10 | Low | `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign/SignFlowStateHolder.kt:954`, `PendingSubmissionStore.kt:56-57`, `PendingLinkStore.kt:56-62` | `SignFlowStateHolder.live` silently defaults to an ephemeral in-memory `PendingSubmissionStore`, and `fromKeyValue` over `PreferencesLinkStore` writes via async `apply()` instead of synchronous `commit()`. |
| AND-11 | Low | `apps/android/app/src/main/kotlin/com/opensquadron/app/wallet/WalletBridge.kt:80`, `WalletBridge.kt:128-142` | `WalletBridge.sign` defaults to `SignRoute.SignAndSend` and does not itself enforce `SignOnly` on `SignAction.V_approve`, `V_execute`, or `V_approveAndExecute`, leaving ruling (a) enforced only in `SubmitSignedActionUseCase`. |

**AND-07 — Unverified block-height agreement, missing slot sanity check, and single-endpoint `lastValidBlockHeight`.**
- *File and line:* `SignChainGateway.kt:569-601`, `:1035-1041`, `:1077-1118`; `SolanaRpc.kt:98-99, 231-239`.
- *Concrete inputs:*
  1. Real mainnet `blockHeight = 295_000_010`, `absoluteSlot = 318_000_010`, honest `lastValidBlockHeight = 295_000_150`. Both endpoints suffer the `getBlockHeight == slot` defect and return `318_000_010` while returning `null` for an in-flight signature. `SignChainGateway.kt:584` evaluates `318_000_010 > 295_000_150 && 318_000_010 > 295_000_150` as true, returns `SignatureCheckResult.Expired` (`:593`) ~150 blocks early, clears `PendingSubmissionStore` (`SignUseCases.kt:699`), and allows a second signature while the first transaction can still land.
  2. One endpoint returns `slot = 318_000_151` and the other returns real `blockHeight = 295_000_151` (a 23,000,000-block disagreement) for `lastValidBlockHeight = 295_000_150`. Line `:584` does not check `abs(primaryHeight - secondaryHeight)` and returns `Expired(318_000_151, 295_000_151)` instead of `Unknown`.
  3. `fetchBlockhash` (`SignChainGateway.kt:1035-1041`, `SolanaRpc.kt:232`) calls `getLatestBlockhash` on `primary` alone. If `primary` returns a valid recent blockhash with `lastValidBlockHeight = 0` (or below current height), two honest `getBlockHeight` endpoints immediately exceed it and `:584` declares `Expired` early. Conversely, if a buggy `primary` returns `slot + 150` (`318_000_150`) as `lastValidBlockHeight` while `secondary` is honest (`295_000_010`), `secondaryHeight > lastValidBlockHeight` stays false for ~23M blocks (~100 days), locking the pending submission. In addition, `checkSignatureStatus` queries `primaryRpc` and `secondaryRpc` without verifying independent provider domains or `confirmed`/`finalized` commitment (`SolanaRpc.kt:98-99`).
- *Smallest fix:* Replace raw `getBlockHeight` in `LiveSignChainGateway` with `getEpochInfo` on both independent endpoints (enforcing `providerDomain(primary) != providerDomain(secondary)` and `confirmed`/`finalized` commitment). Require for each endpoint `blockHeight <= absoluteSlot` (and on mainnet `blockHeight < absoluteSlot`, or reject `blockHeight == absoluteSlot` when `absoluteSlot > 0`), require `abs(primary.blockHeight - secondary.blockHeight) <= 150` and `abs(primary.absoluteSlot - secondary.absoluteSlot) <= 150`, and return `SignatureCheckResult.Unknown` on any disagreement or failed sanity check—never `Expired`. Cross-check `fetchBlockhash().lastValidBlockHeight` against the verified block height from both endpoints (`lastValidBlockHeight > maxHeight` and `<= minHeight + 300`) before accepting the built transaction.

**AND-08 — `PendingSubmissionStore` ignores `signer`, causing false vote confirmation and cross-member lockout.**
- *File and line:* `PendingSubmissionStore.kt:48-51, 70-83, 93-119, 153-179`; `SignFlowStateHolder.kt:381-403`; `SignUseCases.kt:306-333`.
- *Concrete input:* On a 2-of-3 multisig `M` (voters Member A and Member B), Proposal #1 is `Active` with 0 approvals. Member A signs `Approve` (`sigA`) and broadcast times out, persisting `PendingSubmission(M, 1, Approve, signer = A, signature = sigA, ...)`. After process restart (or wallet switch), Member B connects and calls `holder.approve(M, 1)`:
  1. While `sigA` is `Unknown`, `startPreparation` (`SignFlowStateHolder.kt:381`) matches Member A's pending record and blocks Member B from casting their independent vote.
  2. Once `sigA` lands on chain, `reconcilePending` clears `(M, 1, Approve)` and transitions `SignFlowStateHolder` to `SignPhase.Result(SignResultOutcome.Confirmed(action = Approve, resultWord = "Approved", signature = sigA, ...))` with `signer = Member B` and `walletSessionsCompleted = 0`, falsely reporting that Member B approved Proposal #1 while quorum is still 1/2.
  3. If no wallet is connected (`signerInfo == null`), `holder.approve(M, 1)` bypasses `SignBlock.NotConnected` and reconciles Member A's record.
  4. Because `save` keys only on `(multisig, index, action)`, a second member saving a vote on the same proposal would overwrite the first member's pending record.
- *Smallest fix:* Include `signer` in `PendingSubmissionStore`'s storage key and `load`/`clear`/`findConflicting` parameters. In `SignFlowStateHolder.startPreparation`, do not reconcile when `signerInfo == null` (fall through to `NotConnected`). Scope vote conflicts (`Approve`, `Reject`, `Cancel`, and the vote leg of `ApproveAndExecute`) to `pending.signer == signer`; if an `Execute` (or `ApproveAndExecute`) by another member is pending, reconcile its status without attributing it as the connected member's own approval.

**AND-09 — Asymmetric RPC history pruning permanently locks a stale `PendingSubmission`.**
- *File and line:* `SignChainGateway.kt:574-579, 1056-1058`; `SignUseCases.kt:710-721`; `SignFlowStateHolder.kt:381-403`.
- *Concrete input:* A member signs `Execute` (or `ApproveAndExecute`, or `Approve`) producing `sig1` with `lastValidBlockHeight = H`. `sig1` lands on chain and fails (`InstructionError`) while connectivity drops during `confirmSignature`, leaving `PendingSubmission` persisted. Days later, `primaryRpc` (an archive node) still returns `{slot: S, err: InstructionError, confirmationStatus: "finalized"}` for `sig1`, while `secondaryRpc` (a non-archive node) has pruned transaction history and returns `null`. Both endpoints agree on live block height `>> H` and agree that the Proposal account is still `Approved` / unexecuted. `evaluateBothStatuses` (`SignChainGateway.kt:1056-1058`) sees `first != null && second == null`, returns `Unknown` immediately (`:579`), and `reconcilePending` (`SignUseCases.kt:710-721`) never clears the record. Because `startPreparation` (`SignFlowStateHolder.kt:381`) always checks `findConflicting` before `readVerifiedProposal`, that proposal action (and `Approve` + `Execute` if `ApproveAndExecute` failed) stays permanently bricked until app data is wiped.
- *Smallest fix:* When `evaluateBothStatuses` sees one `finalized` status and one `null`, still query verified block heights from both endpoints (with AND-07's agreement and slot-sanity checks). Once both endpoints' verified block heights exceed `lastValidBlockHeight` (proving `sig1` can never land in the future), if the single observed status is finalized with `err != null` (or once a two-endpoint verified `readVerifiedProposal` settles whether the action already took effect on chain), clear the stale `PendingSubmission` and let `startPreparation` decide eligibility from the agreed Proposal account.

**AND-10 — `SignFlowStateHolder.live` defaults to an ephemeral `PendingSubmissionStore`, and `fromKeyValue(PreferencesLinkStore)` writes asynchronously.**
- *File and line:* `SignFlowStateHolder.kt:954`; `PendingSubmissionStore.kt:56-57, 196`; `PendingLinkStore.kt:56-62`.
- *Concrete input:* Calling `SignFlowStateHolder.live(scope, primary, secondary, walletTransport, authorizationStore)` without overriding the optional last parameter wires `PendingSubmissionStore.inMemory()` (`SignFlowStateHolder.kt:954`), unlike `authorizationStore` (`:941`) which is required; any process death drops the pending record. Likewise, wiring `PendingSubmissionStore.fromKeyValue(PreferencesLinkStore(context))` (as exercised in `PendingSubmissionStoreTest.kt:123-128`) persists through `SharedPreferences.Editor.apply()` (`PendingLinkStore.kt:57`), which flushes asynchronously and can lose the record on abrupt process death right before or during `sendSignedTransaction`. (`PreferencesPendingSubmissionStore.writeAll` at `PendingSubmissionStore.kt:196` uses synchronous `commit()`, though it discards the boolean return value.)
- *Smallest fix:* Make `pendingSubmissionStore: PendingSubmissionStore` a required parameter on `SignFlowStateHolder.live` (matching `authorizationStore`), document or restrict `fromKeyValue` to synchronous stores (or use `commit()` in `PreferencesLinkStore` / remove `PreferencesLinkStore` from `PendingSubmissionStore` guidance in favour of `PendingSubmissionStore.preferences(context)`), and check `editor.commit()`'s return value in `PreferencesPendingSubmissionStore.writeAll` so a failed disk flush aborts before broadcast.

**AND-11 — `WalletBridge.sign` defaults to `SignRoute.SignAndSend` and does not enforce ruling (a) on `intent.action`.**
- *File and line:* `WalletBridge.kt:80, 128-142`.
- *Concrete input:* Calling `walletBridge.sign(preparedApproveTx, SignIntent(action = SignAction.V_approve, ...))` directly (omitting `route`, or passing `SignRoute.SignAndSend` / `SignRoute.PreferSignOnly`) against a wallet reporting `signTransactions = false` executes `signAndSend(release)` (`WalletBridge.kt:147`) and returns `SignOutcome.Sent(...)` (as existing `WalletBridgeTest.kt:524,553` and `MwaWalletTransportTest.kt:256` still exercise with `SignAction.V_approve`). Currently no production caller outside `SubmitSignedActionUseCase` invokes `WalletBridge.sign`, so the sign flow is not exposed, but the bridge boundary itself does not hold the invariant.
- *Smallest fix:* Change `WalletBridge.sign`'s default parameter to `route: SignRoute = SignRoute.SignOnly` and clamp `route` to `SignRoute.SignOnly` inside `WalletBridge.sign` whenever `intent.action` is `SignAction.V_approve`, `SignAction.V_execute`, or `SignAction.V_approveAndExecute` (updating direct `SignAndSend` unit tests to use `SignAction.V_reject` or `SignAction.V_cancel`).

COUNTS3 block=0 high=0 medium=2 low=4

## Fix round 3

Baseline red run before production fixes (`17209ed` + `Qa03bPass3RegressionTest.kt` only): `ANDROID-GATE FAIL chaincore=621/621 app=OK apptests=FAIL:92/97 duration=108` (all 5 `Qa03bPass3RegressionTest` methods failed at their target assertions; all 92 existing app tests and 621 chaincore tests passed).
Verification after fix: `ANDROID-GATE PASS chaincore=622/622 app=OK apptests=99/99 duration=242`; workspace `npm run typecheck`, `npm test`, and guards (`text-gate`, `secret-scan`, `check-frozen`, `check-boundaries`) all exited `0`.

- **AND-07 (Medium)**
  - **Fix:** Added `Expiry.kt` in `apps/android/chaincore/rpc` mirroring `packages/solana/src/expiry.ts` (`parseEpochInfo`, `isPlausibleHeightReading`, `evaluateAgreedHeights`, `evaluateBlockhashExpiry`: enforces independent HTTPS provider domains, `blockHeight < slot`, consistent epoch fields, slot-and-height progression across polls without regression/overspeed/stall, bounded endpoint slot and height gap `<= 150`, inter-endpoint slot-height consistency, and both heights strictly above `lastValidBlockHeight` for `Expired`, returning `"unknown, ask again"` on any disagreement or implausible value). Added `SolanaRpc.getEpochInfo`, `SolanaRpc.readVerifiedHeights`, `SolanaRpc.checkBlockhashExpiry` (preferring `getEpochInfo` with `getSlot` + `getBlockHeight` fallback only on `-32601`/`-32602`, enforcing independent provider domains and `confirmed`/`finalized` commitment), and `SolanaRpc.readVerifiedSignatureStatus`. Updated `LiveSignChainGateway` (`SignChainGateway.kt`) to remove raw `getBlockHeight`, route `checkSignatureStatus` through `verifiedRpc.readVerifiedSignatureStatus` and `verifiedRpc.checkBlockhashExpiry` with per-signature poll-progression tracking and post-height signature re-check, and cross-check `fetchBlockhash().lastValidBlockHeight` against two-endpoint verified heights (`lastValid > maxHeight && lastValid <= minHeight + 300`).
  - **Tests:** `Qa03bPass3RegressionTest.and07BlockHeightExpiryRequiresAgreedPlausibleEpochInfoAndVerifiedLastValidBlockHeight` (failed before fix), `RpcTest.blockhashExpiryUsesEpochInfoRejectsSlotAsHeightAndTracksSlotProgression`, `SignLivePipelineTest.liveDualEndpointSignatureStatusBlockHeightExpiryAndProcessRestart`.

- **AND-08 (Medium)**
  - **Fix:** Scoped `PendingSubmissionStore` (`PendingSubmissionStore.kt`) storage keys, `load`, `loadForProposal`, `save`, `clear`, and `findConflicting` by `(multisig, index, action, signer)` (with `loadPendingExecutions(multisig, index)` for squadron-scoped execution checks). Updated `SignFlowStateHolder.startPreparation` and `retry()` (`SignFlowStateHolder.kt`) so disconnected sessions (`signerInfo == null`) fall through to `SignBlock.NotConnected`, vote conflicts (`Approve`, `Reject`, `Cancel`, and the vote leg of `ApproveAndExecute`) match only `pending.signer == signer`, and cross-member pending executions (`Execute`/`ApproveAndExecute`) reconcile without attributing another member's landed transaction as the connected member's confirmation (clearing the settled entry and re-evaluating verified chain state to `AlreadyExecuted` or `Ready`). Mirrored cross-member non-attribution in `SubmitSignedActionUseCase.execute` (`SignUseCases.kt`).
  - **Tests:** `Qa03bPass3RegressionTest.and08PendingSubmissionIsScopedBySignerAndDoesNotBlockOrMisattributeAnotherMember` (failed before fix), `PendingSubmissionStoreTest.preferencesPendingSubmissionStoreSurvivesProcessRestartClearsAndDropsCorruptData`, `SignFlowStateHolderTest.and08And09CrossMemberExecutionReconcilesWithoutFalseAttributionAndStaleAsymmetricFailsClosedOnMismatch`.

- **AND-09 (Low)**
  - **Fix:** Added `SignatureCheckResult.StaleAsymmetric` (`SignChainGateway.kt`). When `LiveSignChainGateway.checkSignatureStatus` sees one `finalized` status and one `null` (archive vs pruned history), it runs AND-07's verified `checkBlockhashExpiry` and a post-height signature re-check; only when both endpoints agree via plausible readings that `lastValidBlockHeight` has passed and the re-check remains one `finalized` + one `null` does it emit `StaleAsymmetric` (non-finalized `confirmed` + `null`, pre-expiry, or implausible heights remain `Unknown`). Updated `SubmitSignedActionUseCase.reconcilePending` (`SignUseCases.kt`) to require a two-endpoint matched `readVerifiedProposal` before clearing the stale record and settling to `FailedOnChain` (when `err != null`), `Confirmed` (when `err == null` and the verified proposal reflects the action), or `Expired` otherwise, failing closed to `Unknown` on proposal mismatch or read error.
  - **Tests:** `Qa03bPass3RegressionTest.and09AsymmetricHistoryPruningPastExpirySettlesViaVerifiedProposalInsteadOfLockingForever` (failed before fix), `SignLivePipelineTest.liveDualEndpointSignatureStatusBlockHeightExpiryAndProcessRestart`, `SignFlowStateHolderTest.and08And09CrossMemberExecutionReconcilesWithoutFalseAttributionAndStaleAsymmetricFailsClosedOnMismatch`.

- **AND-10 (Low)**
  - **Fix:** Made `pendingSubmissionStore: PendingSubmissionStore` a required parameter on `SignFlowStateHolder.live` (`SignFlowStateHolder.kt`). Restricted `KeyValuePendingSubmissionStore` / `PendingSubmissionStore.fromKeyValue` (`PendingSubmissionStore.kt`) to synchronous stores by rejecting `PreferencesLinkStore` (async `apply()`) with `IllegalArgumentException` in favour of `PendingSubmissionStore.preferences(context)`. Checked `editor.commit()` in `PreferencesPendingSubmissionStore.writeAll`, throwing `PendingSubmissionPersistenceException` on failure, and caught it in `SubmitSignedActionUseCase.execute` (`SignUseCases.kt`) before `SubmitProgress.Sending` and before `sendSignedTransaction` so a failed disk flush aborts with `"Not sent"` and zero broadcast calls.
  - **Tests:** `Qa03bPass3RegressionTest.and10LiveRequiresPendingStoreRejectsAsyncPreferencesLinkStoreAndAbortsOnCommitFailure` (failed before fix), `PendingSubmissionStoreTest.keyValuePendingSubmissionStoreAcceptsSynchronousStoreRejectsAsyncPreferencesLinkStoreAndChecksCommit`.

- **AND-11 (Low)**
  - **Fix:** Changed `WalletBridge.sign`'s default parameter to `route: SignRoute = SignRoute.SignOnly` and unconditionally clamped `SignAction.V_approve`, `SignAction.V_execute`, and `SignAction.V_approveAndExecute` to `SignRoute.SignOnly` inside `WalletBridge.sign` (`WalletBridge.kt`), keeping explicit `SignAndSend`/`PreferSignOnly` available only for defensive `SignAction.V_reject` and `SignAction.V_cancel`. Updated direct `SignAndSend` unit tests (`WalletBridgeTest.kt`, `MwaWalletTransportTest.kt`, `WalletSingleEntryTest.kt`, `Qa03bRegressionTest.kt`) to use `SignAction.V_reject` and explicit `SignRoute.SignAndSend`.
  - **Tests:** `Qa03bPass3RegressionTest.and11WalletBridgeEnforcesSignOnlyDefaultAndClampsApproveExecuteAndApproveAndExecute` (failed before fix), `WalletBridgeTest.signDefaultsToSignOnlyAndClampsApproveExecuteAndApproveAndExecute`.

- **Out of scope / left open:** AND-04 (Percolator bilateral counterparty / squadron-key ambiguity and cross-platform vector alignment, ruling b; `apps/android/chaincore/decode/**` untouched) and web AND-01 (ruling c) remain handled separately.

## Final pass (round 3)

Scope: `git diff 17209ed e6504c1` (17 files) against AND-07 to AND-11 and the Fix round 3 claims; AND-04 not re-reviewed. Read-only review from source; Gradle was not run. The fix round's gate line (`ANDROID-GATE PASS chaincore=622/622 app=OK apptests=99/99`) is reported, not reproduced. Test counts agree with it: app `@Test` 92 -> 99 (+5 `Qa03bPass3RegressionTest`, +1 `SignFlowStateHolderTest`, +1 `WalletBridgeTest`), chaincore +1 (`RpcTest`). Paths are under `apps/android/app/src/main/kotlin/com/opensquadron/app/` unless they start with `chaincore/` (`apps/android/chaincore/rpc/src/main/kotlin/opensquadron/chaincore/rpc/`).

| Finding | Verdict | What is left |
|---|---|---|
| AND-04 | Out of scope (open) | Unchanged; Low as it stands. |
| AND-07 | Partially fixed | Expiry now needs plausible, agreeing heights from both endpoints, and statuses are read from both. Residual (Low): `fetchBlockhash` accepts a single-endpoint `lastValidBlockHeight` anywhere in `(maxHeight, minHeight + 300]` (`feature/sign/SignChainGateway.kt:1080`). A primary that deflates it to `maxHeight + 1` passes, and the pending record then expires about 149 blocks before the blockhash really does. |
| AND-08 | Fixed | Store reads and writes are keyed by `(multisig, index, action, signer)`. Disconnected sessions fall through to `NotConnected`. Another member's landed execution is no longer reported as Confirmed. Nothing secret is persisted (`PendingSubmissionStore.kt:288-304`). Presentation gap tracked as AND-13. |
| AND-09 | Fixed | `StaleAsymmetric` is returned only for one finalized status plus one null, after verified two-endpoint expiry and a status re-check (`SignChainGateway.kt:589-625`, `:1102-1116`). It is cleared only after a matched two-endpoint proposal read (`SignUseCases.kt:744-795`, `:974`). |
| AND-10 | Fixed as claimed | `live` now requires the store (`SignFlowStateHolder.kt:991`). `commit()` is checked (`PendingSubmissionStore.kt:276-280`) and a failed save aborts before send (`SignUseCases.kt:498-510`). Notes, not counted: `create` (`SignFlowStateHolder.kt:940`), the constructor (`:50`) and `SubmitSignedActionUseCase` (`SignUseCases.kt:290`, default `null`) still default to non-durable storage, and no production caller wires the holder yet. Real `SharedPreferencesImpl` updates its in-memory map before a failed disk write, so after "Not sent" a retry sees the unsent record as pending until it expires. That fails closed; the test double in `Qa03bPass3RegressionTest.kt:588-597` does not model it. |
| AND-11 | Fixed | Default is `SignOnly`, and approve/execute/approveAndExecute are clamped to it before route selection (`wallet/WalletBridge.kt:83`, `:131`, `:197-200`). The only production caller is `SignUseCases.kt:431`. |

### AND-07 trace (inputs tried)

- *A returns slot as height, B correct:* through `getEpochInfo`, `blockHeight >= absoluteSlot` is rejected (`chaincore/Expiry.kt:138-140`) -> Unknown. Through the fallback (`chaincore/SolanaRpc.kt:284-327`, only on `-32601`/`-32602`), the slot is read before `getBlockHeight`, so a slot-valued height is `>=` the slot and is rejected. If A instead returns a slot-scale height just below its slot, the 23M-block height gap is rejected (`Expiry.kt:222-224`) -> Unknown.
- *Both return slot as height:* both are rejected at `Expiry.kt:138` -> Unknown, never Expired (`Qa03bPass3RegressionTest.kt:202-203`). One contrived case remains, the same as in the TS reference: both endpoints lack `getEpochInfo`, return the slot for `getBlockHeight`, and serve it from a node lagging the `getSlot` node. That passes the per-endpoint check.
- *One endpoint errors:* `readEndpointHeight` returns `null` (`SolanaRpc.kt:298-307`) -> Unknown (`Expiry.kt:189-194`). A status read error throws, and `SignChainGateway.kt:630-631` turns it into Unknown.
- *One endpoint far behind:* a slot gap above 150 gives Unknown (`Expiry.kt:219-221`). Expiry is never declared and preparation fails at `SignChainGateway.kt:1070-1075`, which fails closed.
- *`lastValidBlockHeight` missing in the pending record:* the record is silently dropped on decode (`PendingSubmissionStore.kt:323`) and erased by the next write. That fails open: AND-12. A value above 2^53-1 trips `require` (`SolanaRpc.kt:381`) -> Unknown for good, which fails closed.
- *`processed` on one, absent on the other:* `Undecided` (`SignChainGateway.kt:1108-1114`) -> Unknown without consulting heights.

Behavioural differences from `task/FIX-RPC2:packages/solana/src/expiry.ts` and its caller `client.ts`:
1. `evaluateAgreedHeights` also requires distinct provider domains (`Expiry.kt:196-208`). TS only compares endpoint strings (`expiry.ts:137`) and checks domains in `client.ts`. Same net effect.
2. Kotlin refuses any commitment except `confirmed` and `finalized` (`SolanaRpc.kt:349`, `:395`). TS accepts `processed` with a jitter of 4 (`expiry.ts:99`, `:157`).
3. TS moves on to further endpoints when one of the first two fails (`client.ts:556-570`). Kotlin has exactly two endpoints and returns Unknown.
4. TS `readEndpointHeight` swallows every error (`client.ts:527`). Kotlin catches only the `IOException` family; other errors reach `SignChainGateway.kt:630` -> Unknown. Same outcome.
5. Previous readings: TS keeps them per `confirm()` call. Kotlin keeps them per signature across calls, capped at 64, and clears the whole map when the cap is exceeded (`SignChainGateway.kt:1088-1092`), which resets the slot-progression checks.
6. Status: TS polls one endpoint (`client.ts:602`) and after expiry accepts any single endpoint's error or confirmed status (`:615`). Kotlin needs both endpoints at the same slot for Landed or FailedOnChain. A single finalized status only yields `StaleAsymmetric` after verified expiry. Kotlin is stricter.
7. TS never declares expiry once a signature was seen (`landed`, `client.ts:598`, `:607`). Kotlin keeps no such memory: a signature seen as `processed` earlier and null on both endpoints after verified expiry becomes Expired. That is less conservative but sound, because it cannot land past expiry.
8. An invalid `lastValidBlockHeight` makes TS throw before polling. Kotlin's `require` is caught -> Unknown.
9. The cross-check of `getLatestBlockhash.lastValidBlockHeight` against verified heights (`SignChainGateway.kt:1069-1086`) exists only on Android.

### Regression check

- *Weakened checks:* none. `rereadProposalBestEffort` now also requires `read.match` (`SignUseCases.kt:974`).
- *Error paths reaching the wallet or the send:* none. A failed save returns before send (`SignUseCases.kt:498-510`), a failed blockhash fetch returns `Failure` before the wallet (`SignChainGateway.kt:541-547`), and another member's settled execution re-prepares from chain state (`SignFlowStateHolder.kt:742-749`).
- *Cancellation between verify and send:* there is still no suspension point between `verifySignedBytesBeforeSend` (`SignUseCases.kt:468`) and `onProgress(Sending)` (`:511`). `CancellationException` is rethrown around save and send (`:500`, `:515`).
- *Tests:* none deleted without replacement. `keyValuePendingSubmissionStoreWorksWithInMemoryAndPreferencesLinkStore` was replaced by a test of the new rejection. Direct `SignAndSend` cases moved to `V_reject` with an explicit route. Assertion counts did not drop in any file.
- *UI state:* `StaleAsymmetric` maps onto existing outcomes. Another member's in-flight execution cannot be told apart in `SignUiState`: AND-13.
- *New tests, read against `17209ed`:* `and07...` (old `getBlockHeight` path returns Expired at `:203`), `and08...` (member B is blocked at `:318`), `and09...` (`unsettled` stays true at `:453`), `and10...` (`isOptional` is true at `:467`) and `and11...` (default `SignAndSend` returns `Sent` at `:578`) each fail for the right reason. `SignFlowStateHolderTest.and08And09...`: step 1 would also pass on `17209ed`, and step 2 fails for the right reason (Confirmed attributed to the connected member). `PendingSubmissionStoreTest.keyValue...AndChecksCommit` and `WalletBridgeTest.signDefaultsToSignOnly...` fail for the right reason. `RpcTest.blockhashExpiry...` tests the new chaincore API and has no `17209ed` counterpart.

### New findings

| Id | Severity | File and line | Defect |
|---|---|---|---|
| AND-12 | Low | `feature/sign/PendingSubmissionStore.kt:306-326`, `:151-159`, `:237-258`; `feature/sign/SignUseCases.kt:455-461` | When the pending record cannot be read or written, the action is unlocked instead of blocked. |
| AND-13 | Low | `feature/sign/SignFlowStateHolder.kt:384-399`, `:742-773`; `feature/sign/SignUseCases.kt:353-361`; `feature/sign/SignUiState.kt:340-358` | Another member's pending execution is shown as the connected member's own sending or failed attempt. |

**AND-12.** Inputs:
1. A stored entry lacks `lastValidBlockHeight`, or has a non-integer value or a bad base58 field. `decodeOne` returns `null` (`:323`, `:340`), so `findConflicting` sees nothing and the wallet can be asked to sign the same action again while the first transaction can still land. The next `save` or `clear` of any other entry rewrites the array without the dropped entry. A whole-blob parse failure drops every entry (`:308-310`). This predates this round.
2. On the `SignAndSend` fallback (Reject or Cancel), a failed `save` is swallowed (`SignUseCases.kt:455-461`). After process death no record remains, and a second session can start while the wallet-broadcast transaction can still land.

The on-chain program rejects a duplicate vote, so the cost is a second wallet prompt, not a double effect.

Smallest fix: make decoding fail closed. Keep undecodable entries verbatim when rewriting, and have `findConflicting` return a blocking Unknown for any proposal whose `multisig` and `index` parse, or for every action when they do not. On the `SignAndSend` path, keep the record in an in-memory fallback and report it as unsettled when the save fails.

**AND-13.** Input: member A has an in-flight `Execute` whose status is Unknown. Member B connects and opens Execute. The state becomes `SignPhase.Sending(sigA)` with `signer = B` and `action = Execute` (`SignFlowStateHolder.kt:389-399`), then `Result(Failed(signature = sigA, unsettled = true))` (`:750-773`). In the submit path, A's "Expired" or "Failed" headline is returned as B's outcome (`SignUseCases.kt:353-361`). `SignUiState` has no field for the pending transaction's signer.

This does not open a second wallet session. It tells B that B's own transaction is sending or unknown when B signed nothing.

Smallest fix: add `pendingSigner: Address?` (or an "another member's execution is pending" block) to `SignPhase.Sending` and `SignResultOutcome.Failed`, and set it whenever `pending.signer != signer`.

**AND-07 residual.** Input: the honest height is 295_000_010 on both endpoints. The primary returns a fresh blockhash with `lastValidBlockHeight = 295_000_011`. It passes `SignChainGateway.kt:1080` and is persisted, and `checkSignatureStatus` declares Expired at 295_000_012 while the transaction is valid until about 295_000_160.

Smallest fix: persist a conservative expiry, `max(lastValid, agreed.maxHeight + 150 + 32)`, in `PendingSubmission.lastValidBlockHeight` (`SignUseCases.kt:452`, `:495`), or reject `lastValid < agreed.maxHeight + 150 - 32` in `fetchBlockhash`.

COUNTS4 block=0 high=0 medium=0 low=4
