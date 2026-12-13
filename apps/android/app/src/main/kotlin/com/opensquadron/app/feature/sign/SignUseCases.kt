package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.Ed25519
import com.opensquadron.app.wallet.MAX_TRANSACTION_BYTES
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletSendGuard
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.SquadsPda

/** A fully verified, built and locally checked transaction ready for hold-to-confirm. */
data class PreparedSignContext(
    val action: SignFlowAction,
    val snapshot: VerifiedProposalSnapshot,
    val preparedTx: PreparedTx,
    val intent: SignIntent,
    val executeCheck: SimulationCheck?,
    val preparedAtLocalMs: Long,
    val feePreview: FeePreview? = null,
)

/** Result of [PrepareSignUseCase]. */
sealed interface PrepareSignOutcome {
    data class Ready(val context: PreparedSignContext) : PrepareSignOutcome

    data class Blocked(
        val snapshot: VerifiedProposalSnapshot?,
        val block: SignBlock,
        val executeCheck: SimulationCheck? = null,
    ) : PrepareSignOutcome

    data class Error(
        val message: String,
        val snapshot: VerifiedProposalSnapshot? = null,
    ) : PrepareSignOutcome
}

/**
 * Use-case 1: verifies a proposal from two independent RPC endpoints, checks member permissions
 * and time lock, builds the transaction natively (running execute simulation as a mandatory gate
 * for execute actions), and verifies the built bytes against the local [TransactionVerifier].
 *
 * Never opens a wallet or sends a transaction.
 */
class PrepareSignUseCase(
    private val gateway: SignChainGateway,
    private val verifier: TransactionVerifier,
    private val evidenceStore: VerifiedEvidenceStore? = null,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
) {
    suspend fun execute(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address?,
    ): PrepareSignOutcome {
        if (signer == null) {
            return PrepareSignOutcome.Blocked(snapshot = null, block = SignBlock.NotConnected)
        }

        val readResult = try {
            gateway.readVerifiedProposal(multisig, index)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return PrepareSignOutcome.Error(error.message ?: "Could not read proposal from chain.")
        }

        val snapshot = when (readResult) {
            is SignReadResult.Success -> readResult.snapshot
            is SignReadResult.EndpointMismatch -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = null,
                    block = SignBlock.EndpointMismatch(readResult.endpoints, readResult.read),
                )
            }
            is SignReadResult.NotFound -> {
                return PrepareSignOutcome.Error("Proposal #${index.value} was not found on chain.")
            }
            is SignReadResult.Failure -> {
                return PrepareSignOutcome.Error(readResult.message)
            }
        }

        val view = snapshot.proposal
        if (view.multisig != multisig || view.index != index) {
            return PrepareSignOutcome.Error("The verified squadron or proposal number changed. Reopen the proposal.")
        }
        if (!view.read.match || view.read.endpoints.distinct().size != 2 ||
            view.read.endpoints.size != 2 || view.flags.any { it.code == RiskCode.V_ENDPOINT_MISMATCH }
        ) {
            return PrepareSignOutcome.Blocked(
                snapshot = null,
                block = SignBlock.EndpointMismatch(snapshot.proposal.read.endpoints, snapshot.proposal.read),
            )
        }

        val nowMs = nowMsProvider()
        val eligibilityBlock = SignRules.blockFor(action, snapshot, signer, nowMs)
        if (eligibilityBlock != null) {
            return PrepareSignOutcome.Blocked(snapshot = snapshot, block = eligibilityBlock)
        }

        val built = try {
            gateway.prepareTransaction(action, snapshot, signer)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return PrepareSignOutcome.Error(error.message ?: "Could not prepare transaction.", snapshot)
        }

        val (preparedTx, executeCheck) = when (built) {
            is BuildTransactionResult.Prepared -> built.preparedTx to built.executeCheck
            is BuildTransactionResult.EndpointMismatch -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.EndpointMismatch(built.endpoints, built.read),
                )
            }
            is BuildTransactionResult.TimeLocked -> {
                val releaseLocal = snapshot.localTimeFor(built.releaseAtChainMs)
                val remaining = (built.releaseAtChainMs - snapshot.chainTimeAt(nowMsProvider())).coerceAtLeast(1L)
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.TimeLocked(releaseLocal, remaining),
                )
            }
            is BuildTransactionResult.ExecuteSimulationFailed -> {
                val detail = built.check.error ?: "Execute simulation failed."
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.ExecuteCheckFailed(
                        reason = built.check.reason,
                        detail = detail,
                    ),
                    executeCheck = built.check,
                )
            }
            BuildTransactionResult.PreludeRequiresSeparateExecute -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.ActionUnavailable(
                        ActionUnavailableReason.PreludeRequiresSeparateExecute,
                        "This proposal needs its venue's step before it runs. Approve, then execute.",
                    ),
                )
            }
            is BuildTransactionResult.Failure -> {
                return PrepareSignOutcome.Error(built.message, snapshot)
            }
        }

        // Execute simulation is a hard, non-acknowledgeable gate for execute and approve-and-execute.
        if (action.executesProposal && executeCheck?.verdict != SimulationCheckVerdict.V_confirmed) {
            return PrepareSignOutcome.Blocked(
                snapshot = snapshot,
                block = SignBlock.ExecuteCheckFailed(
                    reason = executeCheck?.reason,
                    detail = executeCheck?.error ?: "Execute simulation did not pass.",
                ),
                executeCheck = executeCheck,
            )
        }

        val intent = SignIntentFactory.intentFor(action, snapshot)
        evidenceStore?.record(snapshot.proposal.multisig, snapshot.proposal.index, snapshot.transactionAccountBytes)

        val verdict = try {
            verifier.verify(preparedTx, signer.value, intent)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            VerifierVerdict.Refuse("malformed", error.message ?: error.javaClass.simpleName)
        }

        return when (verdict) {
            is VerifierVerdict.Refuse -> PrepareSignOutcome.Blocked(
                snapshot = snapshot,
                block = SignBlock.VerificationRefused(verdict.code, verdict.message),
                executeCheck = executeCheck,
            )
            is VerifierVerdict.Pass -> {
                if (action.requiresCompleteDecode && SignRules.hasIncompleteDecode(snapshot)) {
                    PrepareSignOutcome.Blocked(
                        snapshot = snapshot,
                        block = SignRules.incompleteDecodeBlock(snapshot),
                        executeCheck = executeCheck,
                    )
                } else {
                    PrepareSignOutcome.Ready(
                        PreparedSignContext(
                            action = action,
                            snapshot = snapshot,
                            preparedTx = preparedTx,
                            intent = intent,
                            executeCheck = executeCheck,
                            preparedAtLocalMs = nowMsProvider(),
                            feePreview = (verifier as? SignTransactionVerifier)?.feePreview(preparedTx),
                        ),
                    )
                }
            }
        }
    }
}

/** Progress callbacks emitted while [SubmitSignedActionUseCase] runs. */
sealed interface SubmitProgress {
    data object OpeningWallet : SubmitProgress
    data class Sending(val signature: Sig, val pendingSigner: Address? = null) : SubmitProgress
}

/** Outcome of [SubmitSignedActionUseCase]. */
sealed interface SubmitSignOutcome {
    data class Confirmed(
        val context: PreparedSignContext,
        val signature: Sig,
        val confirmedAtMs: Long,
        val confirmedSlot: Long,
        val proposalAfter: VerifiedProposalSnapshot?,
        val settlementBaseline: SettlementBaseline?,
        val initialSettlement: Settlement?,
        // A related pending submission can appear between preparing the review and holding.
        val confirmedAction: SignFlowAction = context.action,
        val walletSessionOccurred: Boolean = true,
    ) : SubmitSignOutcome

    /** Fresh pre-wallet read showed a changed proposal; wallet stayed closed. */
    data class ProposalChanged(val refreshedContext: PreparedSignContext) : SubmitSignOutcome

    data class Blocked(
        val snapshot: VerifiedProposalSnapshot?,
        val block: SignBlock,
        val executeCheck: SimulationCheck? = null,
        val walletSessionOccurred: Boolean = false,
    ) : SubmitSignOutcome

    data class Failed(
        val headline: String,
        val message: String,
        val signature: Sig? = null,
        val retryable: Boolean = true,
        val unsettled: Boolean = false,
        val walletSessionOccurred: Boolean = false,
        val pendingOutcome: PendingSendOutcome? = null,
        val pendingSigner: Address? = null,
        val receiptState: SubmissionNotice.State? = null,
    ) : SubmitSignOutcome

    data class Error(val message: String) : SubmitSignOutcome
}

/** Result of re-checking an unreadable or incomplete stored pending record against both RPC endpoints. */
sealed interface ReconcileUnreadableOutcome {
    data class StillBlocked(
        val block: SignBlock.PendingSubmissionUnreadable,
        val proposalAfter: VerifiedProposalSnapshot? = null,
    ) : ReconcileUnreadableOutcome

    data class Confirmed(
        val action: SignFlowAction,
        val signature: Sig,
        val confirmedAtMs: Long,
        val confirmedSlot: Long,
        val proposalAfter: VerifiedProposalSnapshot?,
        val initialSettlement: Settlement?,
    ) : ReconcileUnreadableOutcome

    data class FailedOnChain(
        val message: String,
        val signature: Sig,
        val pendingSigner: Address?,
        val proposalAfter: VerifiedProposalSnapshot?,
    ) : ReconcileUnreadableOutcome

    /**
     * Another member's or unknown-owner's unreadable entry settled (`Landed` or `FailedOnChain`)
     * and was removed without attributing it as this signer's own confirmation.
     */
    data class ClearedOtherOrUnknown(
        val settledLanded: Boolean,
        val signature: Sig,
        val pendingSigner: Address?,
        val proposalAfter: VerifiedProposalSnapshot?,
    ) : ReconcileUnreadableOutcome
}

/** Result of reconciling a persisted [PendingSubmission] across both independent RPC endpoints. */
sealed interface ReconcilePendingOutcome {
    data class Confirmed(
        val action: SignFlowAction,
        val signature: Sig,
        val confirmedAtMs: Long,
        val confirmedSlot: Long,
        val proposalAfter: VerifiedProposalSnapshot?,
        val initialSettlement: Settlement?,
    ) : ReconcilePendingOutcome

    data class Failed(
        val headline: String,
        val message: String,
        val signature: Sig,
        val retryable: Boolean,
        val unsettled: Boolean,
        val pendingOutcome: PendingSendOutcome,
        val proposalAfter: VerifiedProposalSnapshot?,
    ) : ReconcilePendingOutcome
}

/**
 * Use-case 2: refreshes verification at each handoff, opens exactly one wallet session for one transaction
 * through [WalletBridge.sign], confirms the returned signature through both independent RPC
 * endpoints, re-reads the proposal from both endpoints, and observes initial keeper settlement for
 * execute actions.
 */
class SubmitSignedActionUseCase(
    private val walletBridge: WalletBridge,
    private val gateway: SignChainGateway,
    private val prepareUseCase: PrepareSignUseCase,
    private val settlementTracker: SettlementTracker = SettlementTracker.None,
    private val evidenceStore: VerifiedEvidenceStore? = null,
    private val pendingSubmissionStore: PendingSubmissionStore? = null,
    private val signRoute: SignRoute? = null,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
    private val reviewStillValid: suspend (PreparedSignContext) -> Boolean = { true },
    private val scopeStillValid: (beforeWallet: Boolean) -> Boolean = { true },
) {
    suspend fun execute(
        context: PreparedSignContext,
        signer: Address,
        onProgress: (SubmitProgress) -> Unit,
    ): SubmitSignOutcome {
        var active = context
        if (active.action.requiresCompleteDecode && SignRules.hasIncompleteDecode(active.snapshot)) {
            return SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignRules.incompleteDecodeBlock(active.snapshot),
                executeCheck = active.executeCheck,
            )
        }
        when (
            val conflict = pendingSubmissionStore?.findConflict(
                active.snapshot.proposal.multisig,
                active.snapshot.proposal.index,
                active.action,
                signer,
            )
        ) {
            is PendingConflict.Valid -> {
                val existingPending = conflict.submission
                onProgress(SubmitProgress.Sending(existingPending.signature, pendingSigner = existingPending.signer))
                val reconciled = reconcilePending(existingPending)
                return if (existingPending.signer == signer) {
                    when (reconciled) {
                        is ReconcilePendingOutcome.Confirmed -> SubmitSignOutcome.Confirmed(
                            context = active,
                            signature = reconciled.signature,
                            confirmedAtMs = reconciled.confirmedAtMs,
                            confirmedSlot = reconciled.confirmedSlot,
                            proposalAfter = reconciled.proposalAfter,
                            settlementBaseline = null,
                            initialSettlement = reconciled.initialSettlement,
                            confirmedAction = reconciled.action,
                            walletSessionOccurred = false,
                        )
                        is ReconcilePendingOutcome.Failed -> SubmitSignOutcome.Failed(
                            headline = reconciled.headline,
                            message = reconciled.message,
                            signature = reconciled.signature,
                            retryable = reconciled.retryable,
                            unsettled = reconciled.unsettled,
                            walletSessionOccurred = false,
                            pendingOutcome = reconciled.pendingOutcome,
                            pendingSigner = existingPending.signer,
                            receiptState = if (reconciled.unsettled && pendingSubmissionStore?.isMemoryOnly(existingPending) == true)
                                SubmissionNotice.State.MemoryOnly else null,
                        )
                    }
                } else {
                    // Another member's in-flight execution: attribute strictly to that member, never as this signer's attempt.
                    when (reconciled) {
                        is ReconcilePendingOutcome.Confirmed -> {
                            val block = reconciled.proposalAfter?.let {
                                SignRules.blockFor(active.action, it, signer, nowMsProvider())
                            } ?: SignBlock.ActionUnavailable(
                                ActionUnavailableReason.AlreadyExecuted,
                                "Executed. Nothing to sign.",
                            )
                            SubmitSignOutcome.Blocked(
                                snapshot = reconciled.proposalAfter,
                                block = block,
                                walletSessionOccurred = false,
                            )
                        }
                        is ReconcilePendingOutcome.Failed -> otherMemberPendingFailure(
                            otherMember = existingPending.signer,
                            signature = reconciled.signature,
                            pendingOutcome = reconciled.pendingOutcome,
                        )
                    }
                }
            }
            is PendingConflict.AwaitingReceipt -> return dispatchUnknown(conflict.dispatch, walletOpened = false)
            is PendingConflict.Unreadable -> {
                val reconciled = reconcileUnreadablePending(
                    conflict = conflict,
                    multisig = active.snapshot.proposal.multisig,
                    index = active.snapshot.proposal.index,
                    requestedAction = active.action,
                    currentSigner = signer,
                )
                return when (reconciled) {
                    is ReconcileUnreadableOutcome.StillBlocked -> SubmitSignOutcome.Blocked(
                        snapshot = active.snapshot,
                        block = reconciled.block,
                        executeCheck = active.executeCheck,
                        walletSessionOccurred = false,
                    )
                    is ReconcileUnreadableOutcome.Confirmed -> SubmitSignOutcome.Confirmed(
                        context = active,
                        signature = reconciled.signature,
                        confirmedAtMs = reconciled.confirmedAtMs,
                        confirmedSlot = reconciled.confirmedSlot,
                        proposalAfter = reconciled.proposalAfter,
                        settlementBaseline = null,
                        initialSettlement = reconciled.initialSettlement,
                        confirmedAction = reconciled.action,
                        walletSessionOccurred = false,
                    )
                    is ReconcileUnreadableOutcome.FailedOnChain -> SubmitSignOutcome.Failed(
                        headline = "Failed",
                        message = reconciled.message,
                        signature = reconciled.signature,
                        retryable = true,
                        unsettled = false,
                        walletSessionOccurred = false,
                        pendingOutcome = PendingSendOutcome.FailedOnChain,
                        pendingSigner = reconciled.pendingSigner,
                    )
                    is ReconcileUnreadableOutcome.ClearedOtherOrUnknown -> {
                        if (reconciled.settledLanded) {
                            val block = reconciled.proposalAfter?.let {
                                SignRules.blockFor(active.action, it, signer, nowMsProvider())
                            } ?: SignBlock.ActionUnavailable(
                                ActionUnavailableReason.AlreadyExecuted,
                                "Executed. Nothing to sign.",
                            )
                            SubmitSignOutcome.Blocked(
                                snapshot = reconciled.proposalAfter ?: active.snapshot,
                                block = block,
                                walletSessionOccurred = false,
                            )
                        } else if (reconciled.pendingSigner != null && reconciled.pendingSigner != signer) {
                            otherMemberPendingFailure(
                                otherMember = reconciled.pendingSigner,
                                signature = reconciled.signature,
                                pendingOutcome = PendingSendOutcome.FailedOnChain,
                            )
                        } else {
                            SubmitSignOutcome.Failed(
                                headline = "Failed",
                                message = SignRules.NETWORK_REFUSED_MESSAGE,
                                signature = reconciled.signature,
                                retryable = true,
                                unsettled = false,
                                walletSessionOccurred = false,
                                pendingOutcome = PendingSendOutcome.FailedOnChain,
                                pendingSigner = reconciled.pendingSigner,
                            )
                        }
                    }
                }
            }
            null -> Unit
        }
        val ageMs = nowMsProvider() - context.preparedAtLocalMs
        if (ageMs !in 0L..SignRules.PREPARED_FRESH_MS || active.action.executesProposal) {
            when (
                val refreshed = prepareUseCase.execute(
                    multisig = context.snapshot.proposal.multisig,
                    index = context.snapshot.proposal.index,
                    action = context.action,
                    signer = signer,
                )
            ) {
                is PrepareSignOutcome.Ready -> {
                    if (!SignRules.sameShown(context.snapshot, refreshed.context.snapshot) ||
                        context.feePreview?.priorityLamports != refreshed.context.feePreview?.priorityLamports ||
                        context.executeCheck?.diffs != refreshed.context.executeCheck?.diffs
                    ) {
                        return SubmitSignOutcome.ProposalChanged(refreshed.context)
                    }
                    active = refreshed.context
                }
                is PrepareSignOutcome.Blocked -> {
                    return SubmitSignOutcome.Blocked(
                        snapshot = refreshed.snapshot,
                        block = refreshed.block,
                        executeCheck = refreshed.executeCheck,
                    )
                }
                is PrepareSignOutcome.Error -> {
                    return SubmitSignOutcome.Error(refreshed.message)
                }
            }
        }

        if (active.action.requiresCompleteDecode && SignRules.hasIncompleteDecode(active.snapshot)) {
            return SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignRules.incompleteDecodeBlock(active.snapshot),
                executeCheck = active.executeCheck,
            )
        }

        // AND-12: verify durable storage is readable and writable BEFORE opening the wallet
        // (including Reject and Cancel on the wallet-sends SignAndSend path) so a persistence
        // failure aborts before any wallet session or broadcast can start.
        try {
            pendingSubmissionStore?.verifyWritable()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            return SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "Could not save sending state on this device. Nothing was sent.",
                retryable = true,
                unsettled = false,
                walletSessionOccurred = false,
            )
        }

        val isKeeperExecute = active.action.executesProposal &&
            SignRules.settlesByKeeper(active.snapshot.proposal.actions)
        val baseline = if (isKeeperExecute) {
            try {
                settlementTracker.captureBaseline(active.snapshot)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }

        // Preparing the transaction, simulating and capturing a venue baseline can take seconds.
        // A short-lived blockhash is no proof that membership or votes are still current.
        val reviewMatches = try {
            reviewStillValid(active)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
        if (!reviewMatches) return SubmitSignOutcome.Error("The proposal preview changed. Review it again.")
        handoffBlock(active, signer, beforeWallet = true)?.let { return it }

        evidenceStore?.record(
            active.snapshot.proposal.multisig,
            active.snapshot.proposal.index,
            active.snapshot.transactionAccountBytes,
        )

        onProgress(SubmitProgress.OpeningWallet)
        // Ruling a / AND-02: Approve, Execute and ApproveAndExecute run ONLY through SignOnly,
        // decided from live session capabilities inside WalletBridge (never saved wallet settings).
        // Reject and Cancel prefer SignOnly in the live session and may fall back to SignAndSend.
        val requestedRoute = if (active.action.requiresSignOnly) {
            SignRoute.SignOnly
        } else {
            signRoute ?: SignRoute.PreferSignOnly
        }
        // Mobile Wallet Adapter authorization may itself take minutes. Recheck again inside the
        // association, immediately before WalletBridge releases the transaction to the wallet.
        val request = active
        var dispatch: WalletDispatch? = null
        val guard = WalletSendGuard { transaction, intent ->
            val store = pendingSubmissionStore ?: return@WalletSendGuard false
            if (transaction !== request.preparedTx || intent !== request.intent || dispatch != null ||
                !scopeStillValid(false) || walletBridge.authorization?.account?.address != signer.value
            ) return@WalletSendGuard false
            val marker = WalletDispatch(
                request.snapshot.proposal.multisig, request.snapshot.proposal.index,
                request.action, signer, request.preparedTx.lastValidBlockHeight, request.snapshot.slot, nowMsProvider(),
            )
            store.reserve(marker)
            dispatch = marker
            true
        }
        suspend fun openWallet() = withContext(guard) {
            walletBridge.sign(request.preparedTx, request.intent, requestedRoute)
        }
        val outcome = evidenceStore?.duringWallet(
            context = request,
            refresh = {
                reviewStillValid(request) && handoffBlock(request, signer, beforeWallet = false) == null
            },
            open = ::openWallet,
        ) ?: openWallet()

        if (outcome is SignOutcome.Refused && outcome.code == "sendStateUnavailable") {
            return SubmitSignOutcome.Failed(
                headline = "Not sent", message = "Could not save sending state. Nothing was sent.",
                walletSessionOccurred = true,
            )
        }
        // A wallet may lose the callback after sending. Without a verified receipt retain the
        // exact dispatch, even on timeout, an invalid reply, or an interrupted authorization.
        val released = dispatch
        if (released != null && outcome !is SignOutcome.Sent) {
            if (outcome != SignOutcome.Declined || !forgetDispatch(released)) {
                return dispatchUnknown(released).copy(retryable =
                    walletBridge.authorization?.account?.address == signer.value &&
                        (outcome !is SignOutcome.Unsettled || outcome.retryable))
            }
        }
        return when (outcome) {
            is SignOutcome.Sent -> {
                val signature = try {
                    Sig(outcome.signature)
                } catch (_: IllegalArgumentException) {
                    if (released != null) return dispatchUnknown(released)
                    return SubmitSignOutcome.Failed(
                        headline = "Check proposal",
                        message = "The wallet returned an invalid transaction signature. Check the proposal before signing again.",
                        retryable = true,
                        unsettled = true,
                        walletSessionOccurred = true,
                    )
                }
                val pending = PendingSubmission(
                    multisig = active.snapshot.proposal.multisig,
                    index = active.snapshot.proposal.index,
                    action = active.action,
                    signer = signer,
                    signature = signature,
                    lastValidBlockHeight = active.preparedTx.lastValidBlockHeight,
                    recordedAtMs = nowMsProvider(),
                )
                val persisted = try {
                    released != null && pendingSubmissionStore?.finishDispatch(released, pending) == true
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Wallet already broadcast on SignAndSend: retain in memory and report unsettled.
                    pendingSubmissionStore?.retainInMemoryFallback(pending)
                    false
                }
                onProgress(SubmitProgress.Sending(signature, pendingSigner = signer))
                if (!persisted) {
                    return SubmitSignOutcome.Failed(
                        headline = "Check proposal",
                        message = "The transaction was sent, but this device could not save its status. Check the proposal before signing again.",
                        receiptState = SubmissionNotice.State.MemoryOnly,
                        signature = signature,
                        retryable = true,
                        unsettled = true,
                        walletSessionOccurred = true,
                        pendingOutcome = PendingSendOutcome.Unknown,
                        pendingSigner = signer,
                    )
                }
                confirmAndFinalize(active, pending, isKeeperExecute, baseline)
            }

            is SignOutcome.Signed -> {
                val signedBytes = outcome.transaction()
                if (!verifySignedBytesBeforeSend(active.preparedTx, signer, signedBytes, outcome.signature)) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = "The wallet returned a signature that does not verify against the checked transaction.",
                        retryable = false,
                        walletSessionOccurred = true,
                    )
                }
                val expectedSig = try {
                    Sig(outcome.signature)
                } catch (_: IllegalArgumentException) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = "The wallet returned an invalid transaction signature.",
                        retryable = false,
                        walletSessionOccurred = true,
                    )
                }
                // A slow wallet round trip can span a permission change, vote or cancellation.
                // SignOnly still lets us discard the signature before the first broadcast.
                handoffBlock(active, signer, beforeWallet = false)?.let { return it }
                // AND-06: once the wallet returns a verified signature, persist the sending state
                // and switch to SignPhase.Sending BEFORE broadcasting so Back, timeout, or process
                // death can never turn it into "Not sent" or allow a second wallet session.
                val pending = PendingSubmission(
                    multisig = active.snapshot.proposal.multisig,
                    index = active.snapshot.proposal.index,
                    action = active.action,
                    signer = signer,
                    signature = expectedSig,
                    lastValidBlockHeight = active.preparedTx.lastValidBlockHeight,
                    recordedAtMs = nowMsProvider(),
                )
                try {
                    pendingSubmissionStore?.save(pending)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = "Could not save sending state on this device. Nothing was sent.",
                        retryable = true,
                        unsettled = false,
                        walletSessionOccurred = true,
                    )
                }
                onProgress(SubmitProgress.Sending(expectedSig, pendingSigner = signer))

                val sendResult = try {
                    gateway.sendSignedTransaction(signedBytes)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    return SubmitSignOutcome.Failed(
                        headline = "Check proposal",
                        message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                        signature = expectedSig,
                        retryable = true,
                        unsettled = true,
                        walletSessionOccurred = true,
                        pendingOutcome = PendingSendOutcome.Unknown,
                        pendingSigner = signer,
                    )
                }
                when (sendResult) {
                    is SendResult.Sent -> {
                        if (sendResult.signature != expectedSig) {
                            return SubmitSignOutcome.Failed(
                                headline = "Check proposal",
                                message = "The RPC returned a different signature than the signed transaction. Check again.",
                                signature = expectedSig,
                                retryable = true,
                                unsettled = true,
                                walletSessionOccurred = true,
                                pendingOutcome = PendingSendOutcome.Unknown,
                                pendingSigner = signer,
                            )
                        }
                        confirmAndFinalize(active, pending, isKeeperExecute, baseline, signedBytes = signedBytes)
                    }
                    is SendResult.Failure -> if (sendResult.definiteRefusal) {
                        clearPendingBestEffort(pending)
                        SubmitSignOutcome.Failed(
                            headline = "Not sent",
                            message = sendResult.message,
                            signature = null,
                            retryable = true,
                            unsettled = false,
                            walletSessionOccurred = true,
                        )
                    } else {
                        SubmitSignOutcome.Failed(
                            headline = "Check proposal",
                            message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                            signature = expectedSig,
                            retryable = true,
                            unsettled = true,
                            walletSessionOccurred = true,
                            pendingOutcome = PendingSendOutcome.Unknown,
                            pendingSigner = signer,
                        )
                    }
                }
            }

            SignOutcome.Declined -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = SignRules.WALLET_DECLINED_MESSAGE,
                retryable = true,
                walletSessionOccurred = true,
            )

            SignOutcome.NotConnected -> SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignBlock.NotConnected,
                executeCheck = active.executeCheck,
            )

            SignOutcome.NotAuthorized -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "The wallet withdrew its authorization. Connect again.",
                retryable = false,
                walletSessionOccurred = true,
            )

            is SignOutcome.OtherAccount -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "The wallet returned a different account than ${SignRules.shortAddress(outcome.expected)}.",
                retryable = true,
                walletSessionOccurred = true,
            )

            is SignOutcome.Refused -> SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignBlock.VerificationRefused(outcome.code, outcome.message),
                executeCheck = active.executeCheck,
            )

            is SignOutcome.Unsupported -> if (outcome.signOnlyUnavailable) {
                SubmitSignOutcome.Blocked(
                    snapshot = active.snapshot,
                    block = SignBlock.WalletCannotSignOnly,
                    executeCheck = active.executeCheck,
                    walletSessionOccurred = true,
                )
            } else {
                SubmitSignOutcome.Failed(
                    headline = "Not sent",
                    message = outcome.message,
                    retryable = false,
                    walletSessionOccurred = true,
                )
            }

            // Every wallet-side send is covered by the durable dispatch above. Without one
            // OpenSquadron has no signed bytes to broadcast and must request a fresh review.
            is SignOutcome.TimedOut, is SignOutcome.Unsettled -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "The wallet response was interrupted. OpenSquadron did not broadcast this transaction.",
                walletSessionOccurred = true,
            )

            is SignOutcome.Altered -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = outcome.message,
                retryable = false,
                walletSessionOccurred = true,
            )

            SignOutcome.Busy -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "Another wallet session is already open.",
                retryable = true,
                walletSessionOccurred = false,
            )

            SignOutcome.NoWallet -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "No installed wallet answered.",
                retryable = true,
                walletSessionOccurred = false,
            )

            is SignOutcome.Failed -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = outcome.message,
                retryable = true,
                walletSessionOccurred = true,
            )
        }
    }

    private fun dispatchUnknown(dispatch: WalletDispatch, walletOpened: Boolean = true) = SubmitSignOutcome.Failed(
        headline = "Check proposal",
        message = "The wallet may have submitted this vote. Its receipt is missing.",
        retryable = true,
        unsettled = true,
        pendingOutcome = PendingSendOutcome.Unknown,
        walletSessionOccurred = walletOpened,
        pendingSigner = dispatch.signer,
        receiptState = SubmissionNotice.State.NoReceipt,
    )

    private fun forgetDispatch(dispatch: WalletDispatch): Boolean = try {
        pendingSubmissionStore?.clearDispatch(dispatch) == true
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        false
    }

    /** No signature exists to poll. Compare the exact proposal to the member's intended vote.
     * Expiry requires a fresh proposal at or beyond both independently finalized height slots. */
    internal suspend fun checkDispatch(dispatch: WalletDispatch): String {
        fun current() = scopeStillValid(false) && walletBridge.authorization?.account?.address == dispatch.signer.value
        val switched = "The active wallet or squadron changed. Return with the original key to check this vote."
        if (!current()) return switched
        val expiredAt = try {
            gateway.expiredDispatchSlot(dispatch.lastValidBlockHeight)?.takeIf { it > 0 }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        val read = rereadProposalBestEffort(
            dispatch.multisig, dispatch.index, maxOf(dispatch.minimumSlot, expiredAt ?: 0L),
        )
        currentCoroutineContext().ensureActive()
        if (!current()) return switched
        val proposal = read?.proposal
            ?: return "Couldn’t verify the proposal on both RPCs. The wallet may have sent this vote. Check again later."
        val observed = if (dispatch.action == SignFlowAction.Cancel) dispatch.signer in proposal.cancelled
            else dispatch.signer in proposal.rejected
        val closed = proposal.status in setOf(
            ProposalStatus.V_rejected, ProposalStatus.V_executed, ProposalStatus.V_cancelled,
        )
        val detail = when {
            observed -> "Both RPCs show this key’s ${if (dispatch.action == SignFlowAction.Cancel) "cancellation" else "rejection"} vote. The wallet receipt is unavailable."
            closed -> "The proposal has closed. The missing receipt means we can’t tell whether this vote was sent."
            expiredAt != null -> "The transaction can no longer land. Both RPCs show no matching vote now. Review the proposal before deciding again."
            else -> return "No matching vote is visible yet. The wallet may still have sent it. Check again before starting another action."
        }
        return if (forgetDispatch(dispatch)) detail
            else "The saved record changed or couldn’t be updated. Return to this proposal to check again."
    }

    private suspend fun handoffBlock(
        active: PreparedSignContext,
        signer: Address,
        beforeWallet: Boolean,
    ): SubmitSignOutcome.Blocked? {
        val view = active.snapshot.proposal
        fun blocked(why: SignBlock) = SubmitSignOutcome.Blocked(
            snapshot = null,
            block = why,
            walletSessionOccurred = !beforeWallet,
        )
        val mismatch = SignBlock.EndpointMismatch(view.read.endpoints)
        val read = try {
            gateway.readVerifiedProposal(view.multisig, view.index)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        val snapshot = when (read) {
            is SignReadResult.Success -> read.snapshot
            is SignReadResult.EndpointMismatch -> return blocked(mismatch)
            else -> return blocked(SignBlock.VerificationRefused(
                "unavailable", "Could not refresh the proposal on both RPCs.",
            ))
        }
        if (!snapshot.proposal.read.match || snapshot.proposal.read.endpoints != view.read.endpoints) {
            return blocked(mismatch)
        }
        if (!SignRules.sameShown(active.snapshot, snapshot)) {
            return blocked(SignBlock.VerificationRefused(
                "changed", "The proposal or squadron changed. Review it again.",
            ))
        }
        SignRules.blockFor(active.action, snapshot, signer, nowMsProvider())?.let { return blocked(it) }
        if (active.preparedTx.feePayer != signer || walletBridge.authorization?.account?.address != signer.value ||
            !scopeStillValid(beforeWallet)
        ) {
            return blocked(SignBlock.VerificationRefused(
                "sessionChanged", "The wallet or active session changed. Review it again.",
            ))
        }
        return null
    }

    private fun verifySignedBytesBeforeSend(
        preparedTx: PreparedTx,
        signer: Address,
        signedBytes: ByteArray,
        expectedSignature: String,
    ): Boolean {
        if (signedBytes.size > MAX_TRANSACTION_BYTES) return false
        val clearedBytes = SignCrypto.decodeCanonicalBase64(preparedTx.txB64) ?: return false
        val cleared = TransactionWire.parse(clearedBytes) ?: return false
        val signed = TransactionWire.parse(signedBytes) ?: return false
        if (!signed.message.contentEquals(cleared.message)) return false
        if (signed.signatures.size != cleared.signatures.size) return false
        val expectedSignerKey = try {
            Base58.address(signer.value)
        } catch (_: Exception) {
            return false
        }
        if (!signed.feePayer.contentEquals(expectedSignerKey)) return false
        signed.signatures.forEachIndexed { index, sig ->
            if (TransactionWire.isEmptySignature(sig)) return false
            val key = if (index == 0) expectedSignerKey else signed.signerKeys[index]
            if (!Ed25519.verify(key, cleared.message, sig)) return false
        }
        return Base58.encode(signed.signatures[0]) == expectedSignature
    }

    /**
     * Checks a persisted [PendingSubmission] against both independent RPC endpoints without opening
     * a wallet session. Clears the stored submission ONLY when both endpoints decide that it landed,
     * failed on chain, or expired by block height.
     */
    suspend fun reconcilePending(pending: PendingSubmission): ReconcilePendingOutcome {
        val checked = try {
            gateway.checkSignatureStatus(pending.signature, pending.lastValidBlockHeight)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        }

        val minimumSlot = when (checked) {
            is SignatureCheckResult.Landed -> checked.status.slot
            is SignatureCheckResult.FailedOnChain -> checked.status.slot
            is SignatureCheckResult.StaleAsymmetric -> checked.observedStatus.slot
            else -> 0L
        }
        val proposalAfter = rereadProposalBestEffort(pending.multisig, pending.index, minimumSlot)

        return when (checked) {
            is SignatureCheckResult.Landed -> {
                clearPendingBestEffort(pending)
                val confirmedAtMs = nowMsProvider()
                val initialSettlement = checkInitialSettlementBestEffort(
                    pending = pending,
                    proposalAfter = proposalAfter,
                    confirmedSlot = checked.status.slot,
                    confirmedAtMs = confirmedAtMs,
                )
                ReconcilePendingOutcome.Confirmed(
                    action = pending.action,
                    signature = pending.signature,
                    confirmedAtMs = confirmedAtMs,
                    confirmedSlot = checked.status.slot,
                    proposalAfter = proposalAfter,
                    initialSettlement = initialSettlement,
                )
            }
            is SignatureCheckResult.FailedOnChain -> {
                clearPendingBestEffort(pending)
                ReconcilePendingOutcome.Failed(
                    headline = "Failed",
                    message = checked.message,
                    signature = pending.signature,
                    retryable = true,
                    unsettled = false,
                    pendingOutcome = PendingSendOutcome.FailedOnChain,
                    proposalAfter = proposalAfter,
                )
            }
            is SignatureCheckResult.Expired -> {
                clearPendingBestEffort(pending)
                ReconcilePendingOutcome.Failed(
                    headline = "Expired",
                    message = SignRules.TRANSACTION_EXPIRED_MESSAGE,
                    signature = pending.signature,
                    retryable = true,
                    unsettled = false,
                    pendingOutcome = PendingSendOutcome.Expired,
                    proposalAfter = proposalAfter,
                )
            }
            is SignatureCheckResult.StaleAsymmetric -> {
                if (proposalAfter == null) {
                    ReconcilePendingOutcome.Failed(
                        headline = "Check proposal",
                        message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                        signature = pending.signature,
                        retryable = true,
                        unsettled = true,
                        pendingOutcome = PendingSendOutcome.Unknown,
                        proposalAfter = null,
                    )
                } else {
                    clearPendingBestEffort(pending)
                    when {
                        checked.observedStatus.err != null -> ReconcilePendingOutcome.Failed(
                            headline = "Failed",
                            message = SignRules.NETWORK_REFUSED_MESSAGE,
                            signature = pending.signature,
                            retryable = true,
                            unsettled = false,
                            pendingOutcome = PendingSendOutcome.FailedOnChain,
                            proposalAfter = proposalAfter,
                        )
                        hasActionTakenEffect(pending, proposalAfter) -> {
                            val confirmedAtMs = nowMsProvider()
                            val initialSettlement = checkInitialSettlementBestEffort(
                                pending = pending,
                                proposalAfter = proposalAfter,
                                confirmedSlot = checked.observedStatus.slot,
                                confirmedAtMs = confirmedAtMs,
                            )
                            ReconcilePendingOutcome.Confirmed(
                                action = pending.action,
                                signature = pending.signature,
                                confirmedAtMs = confirmedAtMs,
                                confirmedSlot = checked.observedStatus.slot,
                                proposalAfter = proposalAfter,
                                initialSettlement = initialSettlement,
                            )
                        }
                        else -> ReconcilePendingOutcome.Failed(
                            headline = "Expired",
                            message = SignRules.TRANSACTION_EXPIRED_MESSAGE,
                            signature = pending.signature,
                            retryable = true,
                            unsettled = false,
                            pendingOutcome = PendingSendOutcome.Expired,
                            proposalAfter = proposalAfter,
                        )
                    }
                }
            }
            is SignatureCheckResult.Unknown -> {
                // Keep pendingSubmissionStore intact so no second wallet session can start until decided.
                ReconcilePendingOutcome.Failed(
                    headline = "Check proposal",
                    message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                    signature = pending.signature,
                    retryable = true,
                    unsettled = true,
                    pendingOutcome = PendingSendOutcome.Unknown,
                    proposalAfter = proposalAfter,
                )
            }
        }
    }

    /**
     * Re-checks an unreadable or incomplete stored pending record against both independent RPC
     * endpoints without relying on block-height expiry. Clears ONLY that verbatim entry when both
     * endpoints agree the recovered signature landed or failed on chain; otherwise keeps it intact
     * and blocks signing.
     */
    suspend fun reconcileUnreadablePending(
        conflict: PendingConflict.Unreadable,
        multisig: Address,
        index: U64,
        requestedAction: SignFlowAction,
        currentSigner: Address,
    ): ReconcileUnreadableOutcome {
        val block = SignBlock.PendingSubmissionUnreadable(
            detail = SignRules.unreadablePendingDetail(conflict, currentSigner),
            signature = conflict.signature,
            pendingSigner = conflict.pendingSigner,
        )
        val sig = conflict.signature
        val rawEntry = conflict.rawEntry
        if (conflict.wholeStoreCorrupt || sig == null || rawEntry == null) {
            return ReconcileUnreadableOutcome.StillBlocked(block)
        }
        val checked = try {
            gateway.checkSignatureStatusWithoutExpiry(sig)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        }
        return when (checked) {
            is SignatureCheckResult.Landed -> {
                val cleared = try {
                    pendingSubmissionStore?.clearUnreadableEntry(rawEntry)
                    true
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    false
                }
                if (!cleared) {
                    return ReconcileUnreadableOutcome.StillBlocked(block)
                }
                val proposalAfter = rereadProposalBestEffort(multisig, index, checked.status.slot)
                val pendingAction = conflict.pendingAction
                if (conflict.pendingSigner == currentSigner && pendingAction != null) {
                    val confirmedAtMs = nowMsProvider()
                    val synthetic = PendingSubmission(
                        multisig = multisig,
                        index = index,
                        action = pendingAction,
                        signer = currentSigner,
                        signature = sig,
                        lastValidBlockHeight = 0L,
                        recordedAtMs = confirmedAtMs,
                    )
                    val initialSettlement = checkInitialSettlementBestEffort(
                        pending = synthetic,
                        proposalAfter = proposalAfter,
                        confirmedSlot = checked.status.slot,
                        confirmedAtMs = confirmedAtMs,
                    )
                    ReconcileUnreadableOutcome.Confirmed(
                        action = pendingAction,
                        signature = sig,
                        confirmedAtMs = confirmedAtMs,
                        confirmedSlot = checked.status.slot,
                        proposalAfter = proposalAfter,
                        initialSettlement = initialSettlement,
                    )
                } else {
                    ReconcileUnreadableOutcome.ClearedOtherOrUnknown(
                        settledLanded = true,
                        signature = sig,
                        pendingSigner = conflict.pendingSigner,
                        proposalAfter = proposalAfter,
                    )
                }
            }
            is SignatureCheckResult.FailedOnChain -> {
                val cleared = try {
                    pendingSubmissionStore?.clearUnreadableEntry(rawEntry)
                    true
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    false
                }
                if (!cleared) {
                    return ReconcileUnreadableOutcome.StillBlocked(block)
                }
                val proposalAfter = rereadProposalBestEffort(multisig, index, checked.status.slot)
                if (conflict.pendingSigner == currentSigner) {
                    ReconcileUnreadableOutcome.FailedOnChain(
                        message = checked.message,
                        signature = sig,
                        pendingSigner = conflict.pendingSigner,
                        proposalAfter = proposalAfter,
                    )
                } else {
                    ReconcileUnreadableOutcome.ClearedOtherOrUnknown(
                        settledLanded = false,
                        signature = sig,
                        pendingSigner = conflict.pendingSigner,
                        proposalAfter = proposalAfter,
                    )
                }
            }
            is SignatureCheckResult.Expired,
            is SignatureCheckResult.StaleAsymmetric,
            is SignatureCheckResult.Unknown -> ReconcileUnreadableOutcome.StillBlocked(block)
        }
    }

    private fun otherMemberPendingFailure(
        otherMember: Address,
        signature: Sig,
        pendingOutcome: PendingSendOutcome,
    ): SubmitSignOutcome.Failed = when (pendingOutcome) {
        PendingSendOutcome.Unknown -> SubmitSignOutcome.Failed(
            headline = SignRules.OTHER_MEMBER_EXECUTION_HEADLINE,
            message = SignRules.otherMemberExecutionUnknownMessage(otherMember),
            signature = signature,
            retryable = true,
            unsettled = true,
            walletSessionOccurred = false,
            pendingOutcome = PendingSendOutcome.Unknown,
            pendingSigner = otherMember,
        )
        PendingSendOutcome.Expired -> SubmitSignOutcome.Failed(
            headline = SignRules.OTHER_MEMBER_EXECUTION_EXPIRED_HEADLINE,
            message = SignRules.otherMemberExecutionExpiredMessage(otherMember),
            signature = signature,
            retryable = true,
            unsettled = false,
            walletSessionOccurred = false,
            pendingOutcome = PendingSendOutcome.Expired,
            pendingSigner = otherMember,
        )
        PendingSendOutcome.FailedOnChain -> SubmitSignOutcome.Failed(
            headline = SignRules.OTHER_MEMBER_EXECUTION_FAILED_HEADLINE,
            message = SignRules.otherMemberExecutionFailedMessage(otherMember),
            signature = signature,
            retryable = true,
            unsettled = false,
            walletSessionOccurred = false,
            pendingOutcome = PendingSendOutcome.FailedOnChain,
            pendingSigner = otherMember,
        )
    }

    private suspend fun confirmAndFinalize(
        active: PreparedSignContext,
        pending: PendingSubmission,
        isKeeperExecute: Boolean,
        baseline: SettlementBaseline?,
        signedBytes: ByteArray? = null,
    ): SubmitSignOutcome {
        val signature = pending.signature
        val confirmed = try {
            gateway.confirmSignature(signature, pending.lastValidBlockHeight, signedBytes)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            return SubmitSignOutcome.Failed(
                headline = "Check proposal",
                message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                signature = signature,
                retryable = true,
                unsettled = true,
                walletSessionOccurred = true,
                pendingOutcome = PendingSendOutcome.Unknown,
                pendingSigner = pending.signer,
            )
        }

        val status = when (confirmed) {
            is ConfirmResult.Confirmed -> {
                clearPendingBestEffort(pending)
                confirmed.status
            }
            is ConfirmResult.Failed -> {
                val errStatus = confirmed.status
                if (errStatus != null && errStatus.err != null) {
                    clearPendingBestEffort(pending)
                    return SubmitSignOutcome.Failed(
                        headline = "Failed",
                        message = confirmed.message,
                        signature = signature,
                        retryable = true,
                        unsettled = false,
                        walletSessionOccurred = true,
                        pendingOutcome = PendingSendOutcome.FailedOnChain,
                        pendingSigner = pending.signer,
                    )
                }
                return SubmitSignOutcome.Failed(
                    headline = "Check proposal",
                    message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                    signature = signature,
                    retryable = true,
                    unsettled = true,
                    walletSessionOccurred = true,
                    pendingOutcome = PendingSendOutcome.Unknown,
                    pendingSigner = pending.signer,
                )
            }
            is ConfirmResult.Expired -> {
                clearPendingBestEffort(pending)
                return SubmitSignOutcome.Failed(
                    headline = "Expired",
                    message = SignRules.TRANSACTION_EXPIRED_MESSAGE,
                    signature = signature,
                    retryable = true,
                    unsettled = false,
                    walletSessionOccurred = true,
                    pendingOutcome = PendingSendOutcome.Expired,
                    pendingSigner = pending.signer,
                )
            }
            is ConfirmResult.Unknown, ConfirmResult.TimedOut -> return SubmitSignOutcome.Failed(
                headline = "Check proposal",
                message = SignRules.TRANSACTION_UNKNOWN_MESSAGE,
                signature = signature,
                retryable = true,
                unsettled = true,
                walletSessionOccurred = true,
                pendingOutcome = PendingSendOutcome.Unknown,
                pendingSigner = pending.signer,
            )
        }

        val confirmedAtMs = nowMsProvider()
        val proposalAfter = rereadProposalBestEffort(
            active.snapshot.proposal.multisig,
            active.snapshot.proposal.index,
            maxOf(status.slot, active.snapshot.slot),
            active.snapshot,
        )

        val initialSettlement = if (isKeeperExecute) {
            try {
                settlementTracker.checkSettlement(
                    snapshot = active.snapshot,
                    executeSignature = signature,
                    executeSlot = status.slot,
                    baseline = baseline,
                    nowMs = confirmedAtMs,
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }

        return SubmitSignOutcome.Confirmed(
            context = active,
            signature = signature,
            confirmedAtMs = confirmedAtMs,
            confirmedSlot = status.slot,
            proposalAfter = proposalAfter,
            settlementBaseline = baseline,
            initialSettlement = initialSettlement,
        )
    }

    private fun clearPendingBestEffort(pending: PendingSubmission) {
        try {
            pendingSubmissionStore?.clearIfCurrent(pending)
        } catch (_: PendingSubmissionPersistenceException) {
            // Fail closed: leaving the record on disk causes another read-only reconciliation later.
        }
    }

    private fun hasActionTakenEffect(
        pending: PendingSubmission,
        proposalAfter: VerifiedProposalSnapshot,
    ): Boolean {
        val view = proposalAfter.proposal
        return when (pending.action) {
            SignFlowAction.Approve -> pending.signer in view.approved
            SignFlowAction.Reject -> pending.signer in view.rejected
            SignFlowAction.Cancel -> pending.signer in view.cancelled
            SignFlowAction.Execute, SignFlowAction.ApproveAndExecute ->
                view.status == ProposalStatus.V_executed
        }
    }

    private suspend fun checkInitialSettlementBestEffort(
        pending: PendingSubmission,
        proposalAfter: VerifiedProposalSnapshot?,
        confirmedSlot: Long,
        confirmedAtMs: Long,
    ): Settlement? {
        if (proposalAfter == null || !pending.action.executesProposal ||
            !SignRules.settlesByKeeper(proposalAfter.proposal.actions)
        ) {
            return null
        }
        return try {
            settlementTracker.checkSettlement(
                snapshot = proposalAfter,
                executeSignature = pending.signature,
                executeSlot = confirmedSlot,
                baseline = null,
                nowMs = confirmedAtMs,
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun rereadProposalBestEffort(
        multisig: Address,
        index: U64,
        minimumSlot: Long,
        expected: VerifiedProposalSnapshot? = null,
    ): VerifiedProposalSnapshot? = try {
        when (val reread = gateway.readVerifiedProposalAfter(multisig, index, minimumSlot)) {
            is SignReadResult.Success -> reread.snapshot.takeIf { fresh ->
                val view = fresh.proposal
                val read = view.read
                val tx = SquadsPda.transaction(multisig.value, index.value).pubkey
                val proposal = SquadsPda.proposal(multisig.value, index.value).pubkey
                val evidence = read.accounts.associateBy { it.address.value }
                fresh.slot >= minimumSlot && view.multisig == multisig && view.index == index &&
                    view.pdas.transaction.value == tx && view.pdas.proposal.value == proposal &&
                    read.match && read.endpoints.size == 2 && read.endpoints[0] != read.endpoints[1] &&
                    view.flags.none { it.code == RiskCode.V_ENDPOINT_MISMATCH } &&
                    read.accounts.size == evidence.size &&
                    listOf(multisig.value, tx, proposal).all { (evidence[it]?.slot ?: -1L) >= minimumSlot } &&
                    (expected == null || (expected.proposal.read.endpoints == read.endpoints &&
                        expected.proposal.kind == view.kind && expected.proposal.vaultIndex == view.vaultIndex &&
                        expected.payloadHashHex == fresh.payloadHashHex))
            }
            else -> null
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }
}

/**
 * Use-case 3: polls keeper settlement state for executed keeper-venue proposals until a terminal
 * state (`filled`, `refunded`, or non-retryable `failed`) is reached or polling stops.
 */
class TrackSettlementUseCase(
    private val settlementTracker: SettlementTracker,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
    private val pollIntervalMs: Long = 2_000L,
    private val maxPolls: Int = 60,
) {
    suspend fun pollOnce(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
    ): Settlement = settlementTracker.checkSettlement(
        snapshot = snapshot,
        executeSignature = executeSignature,
        executeSlot = executeSlot,
        baseline = baseline,
        nowMs = nowMsProvider(),
    )

    suspend fun track(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
        initial: Settlement?,
        onUpdate: (settlement: Settlement, polling: Boolean) -> Unit,
    ) {
        if (initial != null && isTerminal(initial)) {
            onUpdate(initial, false)
            return
        }
        var latest = initial
        repeat(maxPolls) {
            delay(pollIntervalMs)
            val next = try {
                pollOnce(snapshot, executeSignature, executeSlot, baseline)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                latest
            }
            if (next != null) {
                latest = next
                if (isTerminal(next)) {
                    onUpdate(next, false)
                    return
                }
                onUpdate(next, true)
            }
        }
        latest?.let { onUpdate(it, false) }
    }

    companion object {
        fun isTerminal(settlement: Settlement): Boolean = when (settlement) {
            is SettlementFilled -> true
            is SettlementRefunded -> true
            is SettlementFailed -> !settlement.retryable
            else -> false
        }
    }
}
