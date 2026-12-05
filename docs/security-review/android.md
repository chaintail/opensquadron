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

## Fix round 3 (decoders)

Cross-platform decoder alignment (`DEC-MIRROR`) closes AND-04 and AND-05 ruling b identically across TypeScript (`packages/decode/src/core/percolator.ts`, `packages/venue-percolator/src/write/decode.ts`), Kotlin (`apps/android/chaincore/decode/percolator/PercolatorDecoder.kt`), and Swift (`apps/ios/ChainCore/Sources/Decode/PercolatorDecoder.swift`), and aligns compiled Squads vault message flag handling for Percolator (`ven04.json`) and Phoenix (`ven07.json`) across all three runtimes.

- **Additive contracts (v1.5):** Added optional `counterparty?: { account: Address; side: "long" | "short" }` on `DecodedAction` kinds `perp.open` and `perp.close`, and optional `rentRecipient?: Address` on `perp.account` (`packages/contracts/src/core/decode.ts`, regenerated JSON schemas, OpenAPI, Kotlin `GeneratedModels.kt`, and Swift `GeneratedModels.swift`). Additivity was proved by compiling all 22 npm workspaces and running all contracts tests on unmodified code with only `packages/contracts` changed.
- **AND-04 (Percolator bilateral op 11, ruling b):** Removed the `isOnCurve`/`isWritable` heuristic and long-side default everywhere. Bilateral trades decode only when `context.vault` owns exactly one leg, both portfolios are distinct, both portfolio owners match verified two-endpoint ownership (`percolatorPortfolioOwners` / `requireVerifiedPortfolioOwners`), and the counterparty owner is not in `context.squadronKeys` (vault PDAs and derived ephemeral signers). Every violation fails closed to `unknown` + `UNKNOWN_PROGRAM` with a specific `reason` (`bilateralNoVault`, `bilateralVaultOwnsBothLegs`, `bilateralVaultOwnsNeitherLeg`, `bilateralSquadronCounterparty`, `bilateralOwnerUnverified`, `bilateralAliasedPortfolio`); valid trades emit the vault's side and account plus `counterparty`.
- **AND-05 (Percolator close op 19):** Until every client renders `rentRecipient`, op-19 closes decode only when rent returns to the closing authority (= `context.vault`) with verified portfolio ownership and emit `rentRecipient`; closes to any other recipient fail closed to `unknown` (`closeRentRecipientNotVault`), and unverified owners fail closed (`closeOwnerUnverified`).
- **Vectors and compiled Squads messages:** Replaced `bilateralView` with per-case `context` and `expectedFlags` in `packages/vectors/out/decode-percolator/ix.json` and `ven04.json`; updated `bilateral_open`, `bilateral_close`, `bilateral_precision`, `close_to_owner`, and `close_to_other_recipient`, and added five ruling-b cases (`bilateral_open_short_vault`, `bilateral_vault_both_legs`, `bilateral_vault_neither_leg`, `bilateral_squadron_counterparty`, `bilateral_owner_unverified`; 33 cases in `ix.json`, 48 total in manifest). Removed the Kotlin test overrides (`contextForCase` and the `close_to_other_recipient` bypass) in `PercolatorDecoderTest.kt`. Updated Kotlin and Swift Percolator and Phoenix decoders to accept Squads-promoted account flags on vault/owner/portfolio/canonical-mint keys while keeping fixed accounts strict, passing all `ven04.json` (15 cases, 4 stored messages) and `ven07.json` (10 cases, 8 stored messages) vectors.
- **Verification (three-way differential + gates):** Expanded `tools/proof/diff`, `tools/proof/diff-swift`, and `DifferentialDecodeTest.kt` from 713 to 783 cases (adding `decodePercolator` 52 cases and expanding `decodePhoenix` from 46 to 64 cases). All three platforms produced 0 mismatches and identical overall SHA-256 `260782204a8612e1d8960a8f5e7ae70865bd8aa91a2809347a0069f16577e222` (`proof/diff/android.json`, `proof/diff/ios.json`). Gates: `ANDROID-GATE PASS chaincore=761/761 app=OK apptests=92/92 duration=348`, `IOS-GATE PASS chaincore=75/75 app=OK duration=15`, `WEB-GATE PASS suites=2/2 tests=67/67 failed=- duration=301`.
- **Left open / app-layer change requests:** Wiring `squadronKeys` (all multisig vault PDAs and transaction ephemeral signers) into `VerifiedChainReader.kt` and updating `SignLivePipelineTest.kt` / `Qa03bRegressionTest.kt` (currently passing empty `squadronKeys`); updating `apps/web/src/data/live/venueDecode.test.ts:39` for `rentRecipient`; aligning `packages/decode/src/core/builtins.ts` Phoenix key flag checks with `@opensquadron/venue-phoenix`; and rendering `counterparty` and `rentRecipient` in web/Android/iOS signing screens (plus web AND-01 ruling c).
