package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.AuthorizationStore
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletTransport
import com.opensquadron.app.wallet.WalletTrips
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc

/**
 * State holder for Android S11 signing flows (`approve`, `reject`, `cancel`, `execute`, and
 * time-lock-0 `approveAndExecute`).
 *
 * Exposes one immutable [SignUiState] stream and explicit intent functions so a thin Material 3
 * composable layer can render every S11 state with zero business or verification logic in UI code.
 *
 * Security invariants enforced by construction:
 * - Every proposal is read from two independent RPC endpoints and decoded locally before signing.
 * - Endpoint mismatch and failed execute simulation are non-acknowledgeable stops that keep
 *   hold-to-confirm locked.
 * - All signing routes exclusively through [WalletBridge.sign] with one transaction per wallet
 *   session; concurrent wallet sessions are never started.
 */
class SignFlowStateHolder(
    private val scope: CoroutineScope,
    private val walletBridge: WalletBridge,
    private val prepareUseCase: PrepareSignUseCase,
    private val submitUseCase: SubmitSignedActionUseCase,
    private val trackSettlementUseCase: TrackSettlementUseCase,
    private val pendingSubmissionStore: PendingSubmissionStore = PendingSubmissionStore.inMemory(),
    private val wordingRenderer: WordingRenderer = WordingRenderer(),
    private val walletLabelProvider: (Authorization) -> String = ::defaultWalletLabel,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
) {
    private val _state = MutableStateFlow(SignUiState(signer = currentSignerInfo()))

    /** Single immutable UI state stream for S11. */
    val state: StateFlow<SignUiState> = _state.asStateFlow()

    private var generation: Long = 0L
    private var prepareJob: Job? = null
    private var submitJob: Job? = null
    private var settlementJob: Job? = null

    private var activeProjection: ProposalView? = null
    private var reviewedSnapshot: VerifiedProposalSnapshot? = null
    private var readyContext: PreparedSignContext? = null
    // A status check and all its retries stay read-only until the user returns to the proposal.
    private var checkingOnly = false
    private var activeSettlementTracking: ActiveSettlementTracking? = null
    private var approvedUnlockAtLocalMs: Long? = null

    internal fun checkPending(multisig: Address, index: U64, action: SignFlowAction, signer: Address) {
        if (_state.value.phase != SignPhase.Idle || currentSignerInfo()?.address != signer) return
        checkingOnly = true
        startPreparation(multisig, index, action, keepPreviousProposal = false)
    }

    private fun checked(
        multisig: Address,
        index: U64,
        detail: String,
        signature: Sig? = null,
        otherOrUnknownSigner: Boolean = false,
    ) {
        _state.value = SignUiState(
            multisig = multisig, proposalIndex = index, signer = currentSignerInfo(),
            phase = SignPhase.CheckedSubmission(detail, signature, otherOrUnknownSigner),
            walletSessionsCompleted = _state.value.walletSessionsCompleted,
        )
    }

    /** Opens the Approve sign flow for `(multisig, index)`. */
    fun approve(multisig: Address, index: U64, projection: ProposalView? = null) =
        selectAction(multisig, index, SignFlowAction.Approve, projection)

    /** Opens the Reject sign flow for `(multisig, index)`. */
    fun reject(multisig: Address, index: U64, projection: ProposalView? = null) =
        selectAction(multisig, index, SignFlowAction.Reject, projection)

    /** Opens the Cancel (v2) sign flow for `(multisig, index)`. */
    fun cancel(multisig: Address, index: U64, projection: ProposalView? = null) =
        selectAction(multisig, index, SignFlowAction.Cancel, projection)

    /** Opens the Execute sign flow for `(multisig, index)` (gated by time lock and execute simulation). */
    fun execute(multisig: Address, index: U64, projection: ProposalView? = null) =
        selectAction(multisig, index, SignFlowAction.Execute, projection)

    /** Opens the Approve-and-execute sign flow (allowed only when time lock is 0 and approval meets threshold). */
    fun approveAndExecute(multisig: Address, index: U64, projection: ProposalView? = null) =
        selectAction(multisig, index, SignFlowAction.ApproveAndExecute, projection)

    /** Opens or switches the sign flow for a specific [action]. Ignored while a wallet/send session is active. */
    fun selectAction(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        projection: ProposalView? = null,
        reviewed: VerifiedProposalSnapshot? = null,
    ) {
        if (_state.value.sessionActive || checkingOnly) return
        reviewedSnapshot = reviewed
        activeProjection = projection
        startPreparation(multisig, index, action, keepPreviousProposal = false)
    }

    /**
     * Toggles the warning acknowledgement gate ("I read the warning above").
     *
     * Never unlocks hard stops such as [SignBlock.EndpointMismatch] or [SignBlock.ExecuteCheckFailed].
     */
    fun acknowledge(checked: Boolean) {
        val current = _state.value
        val action = current.action ?: return
        val index = current.proposalIndex ?: return
        if (current.sessionActive || current.phase !is SignPhase.Ready || !current.acknowledgement.required) {
            return
        }
        val context = readyContext ?: return
        if (action.requiresCompleteDecode && SignRules.hasIncompleteDecode(context.snapshot)) {
            return
        }
        val nextAck = current.acknowledgement.copy(acknowledged = checked)
        val canHold = checked && current.proposal?.accountsMatch == true
        val nextHoldPhase = if (canHold) HoldUiPhase.Idle else HoldUiPhase.Locked
        _state.value = current.copy(
            acknowledgement = nextAck,
            hold = SignRules.buildHoldState(
                action = action,
                index = index,
                phase = nextHoldPhase,
                progress = 0f,
                enabled = canHold,
                requiresAcknowledgement = nextAck.required,
            ),
        )
    }

    /** Marks press-down on the hold-to-confirm control. No-op while hold is locked or a session is active. */
    fun onHoldStarted() {
        val current = _state.value
        val action = current.action ?: return
        val index = current.proposalIndex ?: return
        if (!canStartOrAdvanceHold(current)) return
        _state.value = current.copy(
            hold = SignRules.buildHoldState(
                action = action,
                index = index,
                phase = HoldUiPhase.Holding,
                progress = maxOf(current.hold.progress, INITIAL_HOLD_SLIVER),
                enabled = true,
                requiresAcknowledgement = current.acknowledgement.required,
            ),
        )
    }

    /**
     * Advances linear hold-to-confirm progress in `0f..1f`.
     *
     * Reaching `1f` completes the hold and opens exactly one wallet session via [WalletBridge.sign].
     * No-op when hold is locked (for example on endpoint mismatch, failed execute simulation,
     * time lock, or unchecked acknowledgement) or while another session is active.
     */
    fun onHoldProgress(progress: Float) {
        if (progress.isNaN()) return
        val current = _state.value
        val action = current.action ?: return
        val index = current.proposalIndex ?: return
        if (!canStartOrAdvanceHold(current)) return

        val clamped = progress.coerceIn(0f, 1f)
        if (clamped <= 0f) {
            _state.value = current.copy(
                hold = SignRules.buildHoldState(
                    action = action,
                    index = index,
                    phase = HoldUiPhase.Idle,
                    progress = 0f,
                    enabled = true,
                    requiresAcknowledgement = current.acknowledgement.required,
                ),
            )
            return
        }

        if (clamped < 1f) {
            _state.value = current.copy(
                hold = SignRules.buildHoldState(
                    action = action,
                    index = index,
                    phase = HoldUiPhase.Holding,
                    progress = clamped,
                    enabled = true,
                    requiresAcknowledgement = current.acknowledgement.required,
                ),
            )
            return
        }

        val context = readyContext ?: return
        val signer = current.signer?.address ?: return
        launchSubmission(context, signer)
    }

    /** Convenience overload computing linear progress from [elapsedMs] against [HoldState.durationMs]. */
    fun onHoldElapsed(elapsedMs: Long) {
        val duration = _state.value.hold.durationMs
        val fraction = if (elapsedMs <= 0L) 0f else (elapsedMs.toFloat() / duration.toFloat()).coerceIn(0f, 1f)
        onHoldProgress(fraction)
    }

    /** Resets an incomplete hold when the user releases early or slides off the control. */
    fun onHoldCancelled() {
        val current = _state.value
        val action = current.action ?: return
        val index = current.proposalIndex ?: return
        if (current.sessionActive || current.phase !is SignPhase.Ready) return
        if (current.hold.phase != HoldUiPhase.Holding) return
        val canHold = current.hold.enabled
        _state.value = current.copy(
            hold = SignRules.buildHoldState(
                action = action,
                index = index,
                phase = if (canHold) HoldUiPhase.Idle else HoldUiPhase.Locked,
                progress = 0f,
                enabled = canHold,
                requiresAcknowledgement = current.acknowledgement.required,
            ),
        )
    }

    /**
     * Advances local countdown displays (time lock and keeper settlement expiry).
     *
     * When a time-locked Execute reaches its local release timestamp, re-runs two-endpoint chain
     * verification and the execute simulation gate automatically rather than unlocking on local
     * time alone.
     */
    fun tick(nowMs: Long = nowMsProvider()) {
        val current = _state.value
        val phase = current.phase
        when {
            phase is SignPhase.Blocked && phase.block is SignBlock.TimeLocked -> {
                val remaining = (phase.block.releaseAtLocalMs - nowMs).coerceAtLeast(0L)
                if (remaining == 0L) {
                    val multisig = current.multisig
                    val index = current.proposalIndex
                    val action = current.action
                    if (multisig != null && index != null && action != null && !current.sessionActive) {
                        startPreparation(multisig, index, action, keepPreviousProposal = true)
                    }
                } else {
                    _state.value = current.copy(
                        phase = SignPhase.Blocked(
                            phase.block.copy(remainingMs = remaining),
                        ),
                    )
                }
            }

            phase is SignPhase.Result && phase.outcome is SignResultOutcome.Confirmed -> {
                val confirmed = phase.outcome
                val nextUnlock = approvedUnlockAtLocalMs?.let { (it - nowMs).coerceAtLeast(0L) }
                val nextSettlement = confirmed.settlement?.let { active ->
                    SignRules.buildSettlementUi(
                        executeSignature = active.executeSignature,
                        executedAtMs = active.executedAtMs,
                        settlement = active.settlement,
                        nowMs = nowMs,
                        polling = active.polling,
                    )
                }
                if (nextUnlock != confirmed.unlockRemainingMs || nextSettlement != confirmed.settlement) {
                    _state.value = current.copy(
                        phase = SignPhase.Result(
                            confirmed.copy(
                                unlockRemainingMs = nextUnlock,
                                settlement = nextSettlement,
                            ),
                        ),
                    )
                }
            }
        }
    }

    /**
     * Re-runs verification, build and execute simulation from scratch.
     *
     * Allowed in Ready, Blocked, Error, Result, and as explicit "Back" during [SignPhase.Wallet]
     * (cancels the pending wallet session and re-checks chain state). Ignored during [SignPhase.Sending].
     */
    fun retry() {
        val current = _state.value
        if (current.phase is SignPhase.Sending) return
        val failed = (current.phase as? SignPhase.Result)?.outcome as? SignResultOutcome.Failed
        if (failed?.unsettled == true && failed.receiptState != null) checkingOnly = true
        val multisig = current.multisig ?: return
        val index = current.proposalIndex ?: return
        val action = current.action ?: return
        if (current.phase is SignPhase.Wallet) {
            val signer = current.signer?.address ?: currentSignerInfo()?.address
            if (signer != null && pendingSubmissionStore.findConflict(multisig, index, action, signer) != null) {
                return
            }
            submitJob?.cancel()
            submitJob = null
        }
        startPreparation(multisig, index, action, keepPreviousProposal = true)
    }

    /** Triggers an immediate keeper settlement check when viewing a confirmed keeper execute result. */
    fun refreshSettlement() {
        val tracking = activeSettlementTracking ?: return
        val gen = generation
        scope.launch {
            val next = try {
                trackSettlementUseCase.pollOnce(
                    snapshot = tracking.snapshot,
                    executeSignature = tracking.executeSignature,
                    executeSlot = tracking.executeSlot,
                    baseline = tracking.baseline,
                )
            } catch (_: Exception) {
                return@launch
            }
            if (gen != generation) return@launch
            val terminal = TrackSettlementUseCase.isTerminal(next)
            if (terminal) {
                settlementJob?.cancel()
                settlementJob = null
            }
            applySettlementUpdate(next, polling = !terminal)
        }
    }

    /** Dismisses the sign flow back to [SignPhase.Idle]. Refused while in Wallet or Sending. */
    fun dismiss() {
        val current = _state.value
        if (!current.dismissible || current.sessionActive) return
        generation++
        prepareJob?.cancel()
        prepareJob = null
        settlementJob?.cancel()
        settlementJob = null
        readyContext = null
        activeSettlementTracking = null
        activeProjection = null
        reviewedSnapshot = null
        checkingOnly = false
        approvedUnlockAtLocalMs = null
        _state.value = SignUiState(
            signer = currentSignerInfo(),
            walletSessionsCompleted = current.walletSessionsCompleted,
        )
    }

    private fun canStartOrAdvanceHold(current: SignUiState): Boolean {
        if (current.sessionActive) return false
        if (current.phase !is SignPhase.Ready) return false
        if (!current.hold.enabled) return false
        if (current.proposal?.accountsMatch != true) return false
        if (current.acknowledgement.required && !current.acknowledgement.acknowledged) return false
        val action = current.action ?: return false
        if (action.executesProposal && !current.executeCheckPassed) return false
        val context = readyContext ?: return false
        if (action.requiresCompleteDecode && SignRules.hasIncompleteDecode(context.snapshot)) return false
        return true
    }

    private fun startPreparation(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        keepPreviousProposal: Boolean,
    ) {
        val gen = ++generation
        prepareJob?.cancel()
        settlementJob?.cancel()
        settlementJob = null
        readyContext = null
        activeSettlementTracking = null
        approvedUnlockAtLocalMs = null

        val signerInfo = currentSignerInfo()
        val previous = _state.value
        val keptProposal = if (keepPreviousProposal && previous.multisig == multisig && previous.proposalIndex == index) {
            previous.proposal
        } else {
            null
        }

        when (
            val conflict = signerInfo?.let {
                pendingSubmissionStore.findConflict(multisig, index, action, it.address)
            }
        ) {
            is PendingConflict.Valid -> {
                val pending = conflict.submission
                val currentSigner = signerInfo.address
                val otherMember = pending.signer != currentSigner
                val displayAction = if (!otherMember) pending.action else action
                _state.value = SignUiState(
                    multisig = multisig,
                    proposalIndex = index,
                    action = displayAction,
                    phase = SignPhase.Sending(
                        signature = pending.signature,
                        pendingSigner = pending.signer,
                        message = if (otherMember) {
                            SignRules.otherMemberExecutionPendingMessage(pending.signer)
                        } else {
                            null
                        },
                    ),
                    proposal = keptProposal,
                    signer = signerInfo,
                    acknowledgement = AcknowledgementState(),
                    hold = HoldState.locked(action = displayAction, index = index),
                    executeCheckPassed = false,
                    dismissible = false,
                    sessionActive = true,
                    walletSessionsCompleted = previous.walletSessionsCompleted,
                )
                prepareJob = scope.launch {
                    val reconciled = submitUseCase.reconcilePending(pending)
                    if (gen != generation) return@launch
                    applyReconcileOutcome(
                        pending = pending,
                        requestedAction = action,
                        currentSigner = currentSigner,
                        outcome = reconciled,
                    )
                }
                return
            }

            is PendingConflict.AwaitingReceipt -> {
                checkingOnly = true
                _state.value = SignUiState(
                    multisig = multisig, proposalIndex = index, action = conflict.dispatch.action,
                    phase = SignPhase.Checking, signer = signerInfo, proposal = keptProposal,
                    hold = HoldState.locked(conflict.dispatch.action, index),
                    walletSessionsCompleted = previous.walletSessionsCompleted,
                )
                prepareJob = scope.launch {
                    val detail = submitUseCase.checkDispatch(conflict.dispatch)
                    if (gen == generation) checked(multisig, index, detail)
                }
                return
            }

            is PendingConflict.Unreadable -> {
                val currentSigner = signerInfo.address
                if (conflict.wholeStoreCorrupt || conflict.signature == null || conflict.rawEntry == null) {
                    val detail = SignRules.unreadablePendingDetail(conflict, currentSigner)
                    _state.value = SignUiState(
                        multisig = multisig,
                        proposalIndex = index,
                        action = action,
                        phase = SignPhase.Blocked(
                            SignBlock.PendingSubmissionUnreadable(
                                detail = detail,
                                signature = conflict.signature,
                                pendingSigner = conflict.pendingSigner,
                            ),
                        ),
                        proposal = keptProposal,
                        signer = signerInfo,
                        acknowledgement = AcknowledgementState(),
                        hold = HoldState.locked(action = action, index = index),
                        executeCheckPassed = false,
                        dismissible = true,
                        sessionActive = false,
                        walletSessionsCompleted = previous.walletSessionsCompleted,
                    )
                    return
                }
                _state.value = SignUiState(
                    multisig = multisig,
                    proposalIndex = index,
                    action = action,
                    phase = SignPhase.Checking,
                    proposal = keptProposal,
                    signer = signerInfo,
                    acknowledgement = AcknowledgementState(),
                    hold = HoldState.locked(action = action, index = index),
                    executeCheckPassed = false,
                    dismissible = true,
                    sessionActive = false,
                    walletSessionsCompleted = previous.walletSessionsCompleted,
                )
                prepareJob = scope.launch {
                    val reconciled = submitUseCase.reconcileUnreadablePending(
                        conflict = conflict,
                        multisig = multisig,
                        index = index,
                        requestedAction = action,
                        currentSigner = currentSigner,
                    )
                    if (gen != generation) return@launch
                    applyReconcileUnreadableOutcome(
                        multisig = multisig,
                        index = index,
                        requestedAction = action,
                        outcome = reconciled,
                    )
                }
                return
            }

            null -> if (checkingOnly) {
                checked(multisig, index, "There’s no matching pending submission. Return to the proposal for a fresh review.")
                return
            }
        }

        _state.value = SignUiState(
            multisig = multisig,
            proposalIndex = index,
            action = action,
            phase = SignPhase.Checking,
            proposal = keptProposal,
            signer = signerInfo,
            acknowledgement = AcknowledgementState(),
            hold = HoldState.locked(action = action, index = index),
            executeCheckPassed = false,
            dismissible = true,
            sessionActive = false,
            walletSessionsCompleted = previous.walletSessionsCompleted,
        )

        prepareJob = scope.launch {
            val outcome = prepareUseCase.execute(
                multisig = multisig,
                index = index,
                action = action,
                signer = signerInfo?.address,
            )
            if (gen != generation) return@launch
            applyPrepareOutcome(action, index, outcome, changed = false)
        }
    }

    private fun applyPrepareOutcome(
        action: SignFlowAction,
        index: U64,
        outcome: PrepareSignOutcome,
        changed: Boolean,
    ) {
        val current = _state.value
        val projection = activeProjection
        when (outcome) {
            is PrepareSignOutcome.Ready -> {
                val context = outcome.context
                val reviewed = reviewedSnapshot
                if (reviewed != null && (changed || !SignRules.sameShown(reviewed, context.snapshot) ||
                        current.signer?.address != currentSignerInfo()?.address)
                ) {
                    applyPrepareOutcome(
                        action = action,
                        index = index,
                        outcome = PrepareSignOutcome.Blocked(
                            snapshot = null,
                            block = SignBlock.VerificationRefused(
                                "changed", "The proposal, squadron or wallet changed. Review it again.",
                            ),
                        ),
                        changed = false,
                    )
                    return
                }
                if (action.requiresCompleteDecode && SignRules.hasIncompleteDecode(context.snapshot)) {
                    applyPrepareOutcome(
                        action = action,
                        index = index,
                        outcome = PrepareSignOutcome.Blocked(
                            snapshot = context.snapshot,
                            block = SignRules.incompleteDecodeBlock(context.snapshot),
                            executeCheck = context.executeCheck,
                        ),
                        changed = false,
                    )
                    return
                }
                readyContext = context
                val summary = SignRules.toSummary(
                    snapshot = context.snapshot,
                    executeCheck = context.executeCheck,
                    projection = projection,
                    renderer = wordingRenderer,
                )
                val needsAck = SignRules.needsAcknowledgement(action, context.snapshot, projection)
                val ack = AcknowledgementState(required = needsAck, acknowledged = false)
                val executePassed = context.executeCheck?.verdict == SimulationCheckVerdict.V_confirmed
                val canHold = summary.accountsMatch && !needsAck && (!action.executesProposal || executePassed)
                _state.value = current.copy(
                    phase = SignPhase.Ready(changed = changed),
                    proposal = summary,
                    feePreview = context.feePreview,
                    signer = currentSignerInfo(),
                    acknowledgement = ack,
                    hold = SignRules.buildHoldState(
                        action = action,
                        index = index,
                        phase = if (canHold) HoldUiPhase.Idle else HoldUiPhase.Locked,
                        progress = 0f,
                        enabled = canHold,
                        requiresAcknowledgement = needsAck,
                    ),
                    executeCheckPassed = executePassed,
                    dismissible = true,
                    sessionActive = false,
                )
            }

            is PrepareSignOutcome.Blocked -> {
                readyContext = null
                val summary = outcome.snapshot?.let {
                    SignRules.toSummary(
                        snapshot = it,
                        executeCheck = outcome.executeCheck,
                        projection = projection,
                        renderer = wordingRenderer,
                    )
                }
                _state.value = current.copy(
                    phase = SignPhase.Blocked(outcome.block),
                    proposal = summary,
                    signer = currentSignerInfo(),
                    acknowledgement = AcknowledgementState(required = false, acknowledged = false),
                    hold = HoldState.locked(
                        action = action,
                        index = index,
                        longHold = SignRules.isLongHold(action, false),
                        danger = SignRules.isDangerHold(action, false),
                    ),
                    executeCheckPassed = false,
                    dismissible = true,
                    sessionActive = false,
                )
            }

            is PrepareSignOutcome.Error -> {
                readyContext = null
                val summary = outcome.snapshot?.let {
                    SignRules.toSummary(
                        snapshot = it,
                        executeCheck = null,
                        projection = projection,
                        renderer = wordingRenderer,
                    )
                }
                _state.value = current.copy(
                    phase = SignPhase.Error(outcome.message),
                    proposal = summary ?: current.proposal,
                    signer = currentSignerInfo(),
                    acknowledgement = AcknowledgementState(required = false, acknowledged = false),
                    hold = HoldState.locked(action = action, index = index),
                    executeCheckPassed = false,
                    dismissible = true,
                    sessionActive = false,
                )
            }
        }
    }

    private fun launchSubmission(context: PreparedSignContext, signer: Address) {
        val gen = generation
        val current = _state.value
        val action = context.action
        val index = context.snapshot.proposal.index

        // Lock state synchronously before launching so a rapid second call cannot start a second session.
        _state.value = current.copy(
            phase = SignPhase.Wallet,
            hold = SignRules.buildHoldState(
                action = action,
                index = index,
                phase = HoldUiPhase.Completed,
                progress = 1f,
                enabled = false,
                requiresAcknowledgement = current.acknowledgement.required,
            ),
            dismissible = false,
            sessionActive = true,
        )

        submitJob = scope.launch {
            val outcome = submitUseCase.execute(context, signer) { progress ->
                if (gen != generation) return@execute
                when (progress) {
                    SubmitProgress.OpeningWallet -> {
                        _state.value = _state.value.copy(
                            phase = SignPhase.Wallet,
                            dismissible = false,
                            sessionActive = true,
                        )
                    }
                    is SubmitProgress.Sending -> {
                        val otherMember = progress.pendingSigner != null && progress.pendingSigner != signer
                        _state.value = _state.value.copy(
                            phase = SignPhase.Sending(
                                signature = progress.signature,
                                pendingSigner = progress.pendingSigner,
                                message = if (otherMember) {
                                    SignRules.otherMemberExecutionPendingMessage(progress.pendingSigner!!)
                                } else {
                                    null
                                },
                            ),
                            dismissible = false,
                            sessionActive = true,
                        )
                    }
                }
            }
            if (gen != generation) return@launch
            val confirmedAction = (outcome as? SubmitSignOutcome.Confirmed)?.confirmedAction
            applySubmitOutcome(confirmedAction ?: action, index, outcome)
        }
    }

    private fun applySubmitOutcome(action: SignFlowAction, index: U64, outcome: SubmitSignOutcome) {
        val current = _state.value
        when (outcome) {
            is SubmitSignOutcome.Confirmed -> {
                readyContext = null
                val projection = activeProjection
                val afterSummary = outcome.proposalAfter?.let {
                    SignRules.toSummary(it, executeCheck = null, projection = projection, renderer = wordingRenderer)
                }
                val unlockAtLocal = outcome.proposalAfter?.let { after ->
                    if (action == SignFlowAction.Approve &&
                        after.proposal.status == ProposalStatus.V_approved &&
                        after.timeLockSec > 0L
                    ) {
                        after.localTimeFor(after.proposal.statusAt + after.timeLockSec * 1000L)
                    } else {
                        null
                    }
                }
                approvedUnlockAtLocalMs = unlockAtLocal
                val unlockRemaining = unlockAtLocal?.let { (it - outcome.confirmedAtMs).coerceAtLeast(0L) }

                val isKeeperExecute = action.executesProposal &&
                    SignRules.settlesByKeeper(outcome.context.snapshot.proposal.actions)
                val initial = outcome.initialSettlement
                val needsPolling = isKeeperExecute && (initial == null || !TrackSettlementUseCase.isTerminal(initial))
                val settlementUi = if (isKeeperExecute) {
                    SignRules.buildSettlementUi(
                        executeSignature = outcome.signature,
                        executedAtMs = outcome.confirmedAtMs,
                        settlement = initial,
                        nowMs = outcome.confirmedAtMs,
                        polling = needsPolling,
                    )
                } else {
                    null
                }

                _state.value = current.copy(
                    action = action,
                    phase = SignPhase.Result(
                        SignResultOutcome.Confirmed(
                            action = action,
                            resultWord = action.completedWord(afterSummary),
                            signature = outcome.signature,
                            confirmedAtMs = outcome.confirmedAtMs,
                            proposalAfter = afterSummary,
                            executionCandidate = outcome.proposalAfter?.takeIf {
                                action == SignFlowAction.Approve && it.proposal.status == ProposalStatus.V_approved
                            },
                            unlockRemainingMs = unlockRemaining,
                            settlement = settlementUi,
                        ),
                    ),
                    proposal = afterSummary ?: current.proposal,
                    signer = currentSignerInfo(),
                    hold = HoldState.locked(action = action, index = index),
                    dismissible = true,
                    sessionActive = false,
                    walletSessionsCompleted = current.walletSessionsCompleted + if (outcome.walletSessionOccurred) 1 else 0,
                )

                if (isKeeperExecute) {
                    val tracking = ActiveSettlementTracking(
                        snapshot = outcome.context.snapshot,
                        executeSignature = outcome.signature,
                        executeSlot = outcome.confirmedSlot,
                        baseline = outcome.settlementBaseline,
                    )
                    activeSettlementTracking = tracking
                    if (needsPolling) {
                        startSettlementPolling(tracking, initial)
                    }
                }
            }

            is SubmitSignOutcome.ProposalChanged -> {
                applyPrepareOutcome(
                    action = action,
                    index = index,
                    outcome = PrepareSignOutcome.Ready(outcome.refreshedContext),
                    changed = true,
                )
            }

            is SubmitSignOutcome.Blocked -> {
                val completedBefore = current.walletSessionsCompleted
                applyPrepareOutcome(
                    action = action,
                    index = index,
                    outcome = PrepareSignOutcome.Blocked(
                        snapshot = outcome.snapshot,
                        block = outcome.block,
                        executeCheck = outcome.executeCheck,
                    ),
                    changed = false,
                )
                if (outcome.walletSessionOccurred) {
                    _state.value = _state.value.copy(walletSessionsCompleted = completedBefore + 1)
                }
            }

            is SubmitSignOutcome.Failed -> {
                readyContext = null
                _state.value = current.copy(
                    phase = SignPhase.Result(
                        SignResultOutcome.Failed(
                            headline = outcome.headline,
                            message = outcome.message,
                            signature = outcome.signature,
                            retryable = outcome.retryable,
                            unsettled = outcome.unsettled,
                            pendingOutcome = outcome.pendingOutcome,
                            pendingSigner = outcome.pendingSigner,
                            receiptState = outcome.receiptState,
                        ),
                    ),
                    signer = currentSignerInfo(),
                    hold = HoldState.locked(action = action, index = index),
                    dismissible = true,
                    sessionActive = false,
                    walletSessionsCompleted = if (outcome.walletSessionOccurred) {
                        current.walletSessionsCompleted + 1
                    } else {
                        current.walletSessionsCompleted
                    },
                )
            }

            is SubmitSignOutcome.Error -> {
                readyContext = null
                _state.value = current.copy(
                    phase = SignPhase.Error(outcome.message),
                    signer = currentSignerInfo(),
                    hold = HoldState.locked(action = action, index = index),
                    dismissible = true,
                    sessionActive = false,
                )
            }
        }
    }

    private fun applyReconcileOutcome(
        pending: PendingSubmission,
        requestedAction: SignFlowAction,
        currentSigner: Address,
        outcome: ReconcilePendingOutcome,
    ) {
        val current = _state.value
        val projection = activeProjection
        val index = pending.index
        readyContext = null

        if (pending.signer != currentSigner) {
            val stillUnsettled = outcome is ReconcilePendingOutcome.Failed &&
                outcome.pendingOutcome == PendingSendOutcome.Unknown
            if (!stillUnsettled) {
                if (checkingOnly) {
                    val detail = when {
                        outcome is ReconcilePendingOutcome.Confirmed -> "Another member’s execution was confirmed."
                        outcome is ReconcilePendingOutcome.Failed && outcome.pendingOutcome == PendingSendOutcome.Expired ->
                            "Another member’s submission expired."
                        else -> "Another member’s transaction failed on chain."
                    }
                    checked(pending.multisig, pending.index, detail, pending.signature, otherOrUnknownSigner = true)
                    return
                }
                // Another member's execution settled and was cleared: re-evaluate from verified chain
                // state without attributing that member's transaction as this signer's confirmation.
                startPreparation(pending.multisig, pending.index, requestedAction, keepPreviousProposal = true)
                return
            }
            val failed = outcome as ReconcilePendingOutcome.Failed
            val afterSummary = failed.proposalAfter?.let {
                SignRules.toSummary(it, executeCheck = null, projection = projection, renderer = wordingRenderer)
            }
            _state.value = current.copy(
                action = requestedAction,
                phase = SignPhase.Result(
                    SignResultOutcome.Failed(
                        headline = SignRules.OTHER_MEMBER_EXECUTION_HEADLINE,
                        message = SignRules.otherMemberExecutionUnknownMessage(pending.signer),
                        signature = failed.signature,
                        retryable = failed.retryable,
                        unsettled = failed.unsettled,
                        pendingOutcome = failed.pendingOutcome,
                        pendingSigner = pending.signer,
                    ),
                ),
                proposal = afterSummary ?: current.proposal,
                signer = currentSignerInfo(),
                hold = HoldState.locked(action = requestedAction, index = index),
                dismissible = true,
                sessionActive = false,
            )
            return
        }

        val action = pending.action
        when (outcome) {
            is ReconcilePendingOutcome.Confirmed -> {
                applyConfirmedReconcile(
                    action = action,
                    index = index,
                    signature = outcome.signature,
                    confirmedAtMs = outcome.confirmedAtMs,
                    confirmedSlot = outcome.confirmedSlot,
                    proposalAfter = outcome.proposalAfter,
                    initialSettlement = outcome.initialSettlement,
                )
            }

            is ReconcilePendingOutcome.Failed -> {
                val afterSummary = outcome.proposalAfter?.let {
                    SignRules.toSummary(it, executeCheck = null, projection = projection, renderer = wordingRenderer)
                }
                _state.value = current.copy(
                    phase = SignPhase.Result(
                        SignResultOutcome.Failed(
                            headline = outcome.headline,
                            message = outcome.message,
                            signature = outcome.signature,
                            retryable = outcome.retryable,
                            unsettled = outcome.unsettled,
                            pendingOutcome = outcome.pendingOutcome,
                            pendingSigner = pending.signer,
                            receiptState = if (outcome.unsettled && pendingSubmissionStore.isMemoryOnly(pending))
                                SubmissionNotice.State.MemoryOnly else null,
                        ),
                    ),
                    proposal = afterSummary ?: current.proposal,
                    signer = currentSignerInfo(),
                    hold = HoldState.locked(action = action, index = index),
                    dismissible = true,
                    sessionActive = false,
                )
            }
        }
    }

    private fun applyReconcileUnreadableOutcome(
        multisig: Address,
        index: U64,
        requestedAction: SignFlowAction,
        outcome: ReconcileUnreadableOutcome,
    ) {
        val current = _state.value
        val projection = activeProjection
        readyContext = null
        when (outcome) {
            is ReconcileUnreadableOutcome.StillBlocked -> {
                _state.value = current.copy(
                    action = requestedAction,
                    phase = SignPhase.Blocked(outcome.block),
                    signer = currentSignerInfo(),
                    acknowledgement = AcknowledgementState(required = false, acknowledged = false),
                    hold = HoldState.locked(action = requestedAction, index = index),
                    executeCheckPassed = false,
                    dismissible = true,
                    sessionActive = false,
                )
            }
            is ReconcileUnreadableOutcome.Confirmed -> {
                applyConfirmedReconcile(
                    action = outcome.action,
                    index = index,
                    signature = outcome.signature,
                    confirmedAtMs = outcome.confirmedAtMs,
                    confirmedSlot = outcome.confirmedSlot,
                    proposalAfter = outcome.proposalAfter,
                    initialSettlement = outcome.initialSettlement,
                )
            }
            is ReconcileUnreadableOutcome.FailedOnChain -> {
                val afterSummary = outcome.proposalAfter?.let {
                    SignRules.toSummary(it, executeCheck = null, projection = projection, renderer = wordingRenderer)
                }
                _state.value = current.copy(
                    action = requestedAction,
                    phase = SignPhase.Result(
                        SignResultOutcome.Failed(
                            headline = "Failed",
                            message = outcome.message,
                            signature = outcome.signature,
                            retryable = true,
                            unsettled = false,
                            pendingOutcome = PendingSendOutcome.FailedOnChain,
                            pendingSigner = outcome.pendingSigner,
                        ),
                    ),
                    proposal = afterSummary ?: current.proposal,
                    signer = currentSignerInfo(),
                    hold = HoldState.locked(action = requestedAction, index = index),
                    dismissible = true,
                    sessionActive = false,
                )
            }
            is ReconcileUnreadableOutcome.ClearedOtherOrUnknown -> {
                if (checkingOnly) {
                    val detail = if (outcome.settledLanded) "The previous submission was confirmed."
                        else "The previous transaction failed on chain."
                    checked(multisig, index, detail, outcome.signature, otherOrUnknownSigner = true)
                } else startPreparation(multisig, index, requestedAction, keepPreviousProposal = true)
            }
        }
    }

    private fun applyConfirmedReconcile(
        action: SignFlowAction,
        index: U64,
        signature: Sig,
        confirmedAtMs: Long,
        confirmedSlot: Long,
        proposalAfter: VerifiedProposalSnapshot?,
        initialSettlement: Settlement?,
    ) {
        val current = _state.value
        val projection = activeProjection
        val afterSummary = proposalAfter?.let {
            SignRules.toSummary(it, executeCheck = null, projection = projection, renderer = wordingRenderer)
        }
        val unlockAtLocal = proposalAfter?.let { after ->
            if (action == SignFlowAction.Approve &&
                after.proposal.status == ProposalStatus.V_approved &&
                after.timeLockSec > 0L
            ) {
                after.localTimeFor(after.proposal.statusAt + after.timeLockSec * 1000L)
            } else {
                null
            }
        }
        approvedUnlockAtLocalMs = unlockAtLocal
        val unlockRemaining = unlockAtLocal?.let { (it - confirmedAtMs).coerceAtLeast(0L) }

        val isKeeperExecute = proposalAfter != null &&
            action.executesProposal &&
            SignRules.settlesByKeeper(proposalAfter.proposal.actions)
        val needsPolling = isKeeperExecute && (initialSettlement == null || !TrackSettlementUseCase.isTerminal(initialSettlement))
        val settlementUi = if (isKeeperExecute) {
            SignRules.buildSettlementUi(
                executeSignature = signature,
                executedAtMs = confirmedAtMs,
                settlement = initialSettlement,
                nowMs = confirmedAtMs,
                polling = needsPolling,
            )
        } else {
            null
        }

        _state.value = current.copy(
            action = action,
            phase = SignPhase.Result(
                SignResultOutcome.Confirmed(
                    action = action,
                    resultWord = action.completedWord(afterSummary),
                    signature = signature,
                    confirmedAtMs = confirmedAtMs,
                    proposalAfter = afterSummary,
                    executionCandidate = proposalAfter?.takeIf {
                        !checkingOnly && action == SignFlowAction.Approve && it.proposal.status == ProposalStatus.V_approved
                    },
                    unlockRemainingMs = unlockRemaining,
                    settlement = settlementUi,
                ),
            ),
            proposal = afterSummary ?: current.proposal,
            signer = currentSignerInfo(),
            hold = HoldState.locked(action = action, index = index),
            dismissible = true,
            sessionActive = false,
        )

        if (isKeeperExecute && proposalAfter != null) {
            val tracking = ActiveSettlementTracking(
                snapshot = proposalAfter,
                executeSignature = signature,
                executeSlot = confirmedSlot,
                baseline = null,
            )
            activeSettlementTracking = tracking
            if (needsPolling) {
                startSettlementPolling(tracking, initialSettlement)
            }
        }
    }

    private fun startSettlementPolling(tracking: ActiveSettlementTracking, initial: Settlement?) {
        val gen = generation
        settlementJob?.cancel()
        settlementJob = scope.launch {
            trackSettlementUseCase.track(
                snapshot = tracking.snapshot,
                executeSignature = tracking.executeSignature,
                executeSlot = tracking.executeSlot,
                baseline = tracking.baseline,
                initial = initial,
            ) { next, polling ->
                if (gen != generation) return@track
                applySettlementUpdate(next, polling)
            }
        }
    }

    private fun applySettlementUpdate(next: Settlement, polling: Boolean) {
        val current = _state.value
        val resultPhase = current.phase as? SignPhase.Result ?: return
        val confirmed = resultPhase.outcome as? SignResultOutcome.Confirmed ?: return
        val existing = confirmed.settlement ?: return
        val updated = SignRules.buildSettlementUi(
            executeSignature = existing.executeSignature,
            executedAtMs = existing.executedAtMs,
            settlement = next,
            nowMs = nowMsProvider(),
            polling = polling,
        )
        _state.value = current.copy(
            phase = SignPhase.Result(confirmed.copy(settlement = updated)),
        )
    }

    private fun currentSignerInfo(): SignerInfo? {
        val auth = walletBridge.authorization ?: return null
        return SignerInfo(
            address = Address(auth.account.address),
            walletLabel = walletLabelProvider(auth),
        )
    }

    private data class ActiveSettlementTracking(
        val snapshot: VerifiedProposalSnapshot,
        val executeSignature: Sig,
        val executeSlot: Long,
        val baseline: SettlementBaseline?,
    )

    companion object {
        private const val INITIAL_HOLD_SLIVER = 0.002f

        fun defaultWalletLabel(authorization: Authorization): String {
            val pkg = authorization.walletPackage.orEmpty()
            return when {
                "seedvault" in pkg.lowercase() -> "Seed Vault"
                "solflare" in pkg.lowercase() -> "Solflare"
                "phantom" in pkg.lowercase() -> "Phantom"
                !authorization.account.label.isNullOrBlank() -> authorization.account.label
                else -> "Wallet"
            }
        }

        /** Wires a [SignFlowStateHolder] from an existing [WalletBridge] and chain gateway. */
        fun create(
            scope: CoroutineScope,
            walletBridge: WalletBridge,
            gateway: SignChainGateway,
            verifier: TransactionVerifier,
            evidenceStore: VerifiedEvidenceStore? = null,
            pendingSubmissionStore: PendingSubmissionStore = PendingSubmissionStore.inMemory(),
            settlementTracker: SettlementTracker = SettlementTracker.None,
            signRoute: SignRoute? = null,
            wordingRenderer: WordingRenderer = WordingRenderer(),
            walletLabelProvider: (Authorization) -> String = ::defaultWalletLabel,
            nowMsProvider: () -> Long = System::currentTimeMillis,
            settlementPollIntervalMs: Long = 2_000L,
            settlementMaxPolls: Int = 60,
            reviewStillValid: suspend (PreparedSignContext) -> Boolean = { true },
            scopeStillValid: (beforeWallet: Boolean) -> Boolean = { true },
        ): SignFlowStateHolder {
            val prepare = PrepareSignUseCase(
                gateway = gateway,
                verifier = verifier,
                evidenceStore = evidenceStore,
                nowMsProvider = nowMsProvider,
            )
            val submit = SubmitSignedActionUseCase(
                walletBridge = walletBridge,
                gateway = gateway,
                prepareUseCase = prepare,
                settlementTracker = settlementTracker,
                evidenceStore = evidenceStore,
                pendingSubmissionStore = pendingSubmissionStore,
                signRoute = signRoute,
                reviewStillValid = reviewStillValid,
                scopeStillValid = scopeStillValid,
                nowMsProvider = nowMsProvider,
            )
            val track = TrackSettlementUseCase(
                settlementTracker = settlementTracker,
                nowMsProvider = nowMsProvider,
                pollIntervalMs = settlementPollIntervalMs,
                maxPolls = settlementMaxPolls,
            )
            return SignFlowStateHolder(
                scope = scope,
                walletBridge = walletBridge,
                prepareUseCase = prepare,
                submitUseCase = submit,
                trackSettlementUseCase = track,
                pendingSubmissionStore = pendingSubmissionStore,
                wordingRenderer = wordingRenderer,
                walletLabelProvider = walletLabelProvider,
                nowMsProvider = nowMsProvider,
            )
        }

        /** Wires the full live Android signing stack backed by two independent RPC endpoints and [WalletBridge]. */
        fun live(
            scope: CoroutineScope,
            primaryRpcEndpoint: String,
            verificationRpcEndpoint: String,
            walletTransport: WalletTransport,
            authorizationStore: AuthorizationStore,
            pendingSubmissionStore: PendingSubmissionStore,
            rpcTransport: RpcTransport? = null,
            commitment: String = "confirmed",
            decoderRegistry: DecoderRegistry = LiveSignChainGateway.defaultSigningDecoderRegistry(),
            preludeProvider: PreludeProvider = PreludeProvider.None,
            clockReader: ChainClockReader? = null,
            ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
            nowMsProvider: () -> Long = System::currentTimeMillis,
            signRoute: SignRoute? = null,
            confirmPollIntervalMs: Long = LiveSignChainGateway.LIVE_POLL_INTERVAL_MS,
            confirmTimeoutMs: Long = LiveSignChainGateway.DEFAULT_CONFIRM_TIMEOUT_MS,
            expiryPollIntervalMs: Long = confirmPollIntervalMs * 2L,
            resendIntervalMs: Long = LiveSignChainGateway.DEFAULT_RESEND_INTERVAL_MS,
            settlementPollIntervalMs: Long = 2_000L,
            settlementMaxPolls: Int = 60,
            walletTrips: WalletTrips = WalletTrips.None,
            reviewStillValid: suspend (PreparedSignContext) -> Boolean = { true },
            scopeStillValid: (beforeWallet: Boolean) -> Boolean = { true },
        ): SignFlowStateHolder {
            val evidenceStore = VerifiedEvidenceStore()
            val verifier = SignTransactionVerifier(evidenceStore)
            val walletBridge = WalletBridge(
                transport = walletTransport,
                verifier = verifier,
                store = authorizationStore,
                trips = walletTrips,
                beforeRelease = evidenceStore::beforeRelease,
            )
            val gateway = LiveSignChainGateway(
                primaryRpcEndpoint = primaryRpcEndpoint,
                verificationRpcEndpoint = verificationRpcEndpoint,
                rpcTransport = rpcTransport,
                commitment = commitment,
                decoderRegistry = decoderRegistry,
                preludeProvider = preludeProvider,
                clockReader = clockReader,
                ioDispatcher = ioDispatcher,
                nowMsProvider = nowMsProvider,
                confirmPollIntervalMs = confirmPollIntervalMs,
                confirmTimeoutMs = confirmTimeoutMs,
                expiryPollIntervalMs = expiryPollIntervalMs,
                resendIntervalMs = resendIntervalMs,
            )
            val settlementRpc = SolanaRpc(
                endpoint = primaryRpcEndpoint,
                verificationEndpoint = verificationRpcEndpoint,
                transport = rpcTransport ?: HttpRpcTransport(),
                defaultCommitment = commitment,
            )
            val settlementTracker = LiveJupiterSettlementTracker(
                verifiedRpc = settlementRpc,
                commitment = commitment,
                ioDispatcher = ioDispatcher,
            )
            return create(
                scope = scope,
                walletBridge = walletBridge,
                gateway = gateway,
                verifier = verifier,
                evidenceStore = evidenceStore,
                pendingSubmissionStore = pendingSubmissionStore,
                settlementTracker = settlementTracker,
                signRoute = signRoute,
                reviewStillValid = reviewStillValid,
                scopeStillValid = scopeStillValid,
                nowMsProvider = nowMsProvider,
                settlementPollIntervalMs = settlementPollIntervalMs,
                settlementMaxPolls = settlementMaxPolls,
            )
        }
    }
}
