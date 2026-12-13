package com.opensquadron.app.feature.sign

import com.opensquadron.app.ui.kit.KitMotion

import opensquadron.chaincore.decode.core.Description
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.DecodedAction
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionSwap
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskFlag
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.SettlementRefundPending
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead

/**
 * Actions the Android sign flow supports on an existing proposal.
 *
 * Each action maps to one contract [SignAction] and one [PreparedTxPurpose], and runs in its own
 * wallet session (one transaction per session). [ApproveAndExecute] is offered only when the
 * squadron's time lock is 0, there is no venue prelude, and this member's vote reaches threshold.
 */
enum class SignFlowAction(
    val placard: String,
    val resultWord: String,
    val holdVerb: String,
    val signAction: SignAction,
    val purpose: PreparedTxPurpose,
) {
    Approve(
        placard = "Approve",
        resultWord = "Approved",
        holdVerb = "approve",
        signAction = SignAction.V_approve,
        purpose = PreparedTxPurpose.V_proposal_vote,
    ),
    Reject(
        placard = "Reject",
        resultWord = "Rejection vote recorded",
        holdVerb = "reject",
        signAction = SignAction.V_reject,
        purpose = PreparedTxPurpose.V_proposal_vote,
    ),
    Cancel(
        placard = "Vote to cancel",
        resultWord = "Cancellation vote recorded",
        holdVerb = "cancel",
        signAction = SignAction.V_cancel,
        purpose = PreparedTxPurpose.V_proposal_vote,
    ),
    Execute(
        placard = "Execute",
        resultWord = "Executed",
        holdVerb = "execute",
        signAction = SignAction.V_execute,
        purpose = PreparedTxPurpose.V_proposal_execute,
    ),
    ApproveAndExecute(
        placard = "Approve and execute",
        resultWord = "Executed",
        holdVerb = "approve",
        signAction = SignAction.V_approveAndExecute,
        purpose = PreparedTxPurpose.V_proposal_vote,
    );

    val executesProposal: Boolean
        get() = this == Execute || this == ApproveAndExecute

    /** Defensive votes ([Reject], [Cancel]) remain open on undecoded proposals; approval and execution require a complete local decode. */
    val requiresCompleteDecode: Boolean
        get() = this == Approve || this == Execute || this == ApproveAndExecute

    /** Approval and execution run only through sign-only (`signTransactions`), never wallet broadcast. */
    val requiresSignOnly: Boolean
        get() = this == Approve || this == Execute || this == ApproveAndExecute
}

/** Reasons an action is unavailable for the current member or proposal state. */
enum class ActionUnavailableReason {
    NotVoter,
    NotExecutor,
    AlreadyApproved,
    AlreadyRejected,
    AlreadyCancelled,
    AlreadyExecuted,
    AlreadyEnded,
    NotOpenForVotes,
    NotApproved,
    StaleProposal,
    NeedsTimeLockZero,
    NotFinalApproval,
    PreludeRequiresSeparateExecute,
    UnsupportedBatch,
}

/**
 * Why hold-to-confirm is locked in place of being offered.
 *
 * [EndpointMismatch], [ExecuteCheckFailed], and [IncompleteDecode] are hard stops that cannot be
 * acknowledged.
 */
sealed interface SignBlock {
    val message: String

    data object NotConnected : SignBlock {
        override val message: String = "Connect a wallet to vote"
    }

    /** Two independent RPC endpoints returned different bytes or disagreeing clocks. Non-acknowledgeable. */
    data class EndpointMismatch(
        val endpoints: List<String>,
        val read: VerifiedRead? = null,
    ) : SignBlock {
        override val message: String = "Endpoints disagree. Nothing to sign."
    }

    /** Real execute simulation failed on the device's RPC. Non-acknowledgeable gate. */
    data class ExecuteCheckFailed(
        val reason: SimReason?,
        val detail: String,
        val canRepropose: Boolean = reason == SimReason.V_priceBandPassed,
    ) : SignBlock {
        override val message: String = "Execute check failed. Nothing to sign."
    }

    /** Proposal is approved, waiting on the squadron's time lock. */
    data class TimeLocked(
        val releaseAtLocalMs: Long,
        val remainingMs: Long,
    ) : SignBlock {
        override val message: String = "Unlocks in ${SignRules.formatCountdown(remainingMs)}"
    }

    /** The local transaction verifier refused the built transaction before the wallet opened. */
    data class VerificationRefused(
        val code: String,
        val detail: String,
    ) : SignBlock {
        override val message: String = "$detail Nothing to sign."
    }

    /** One or more instructions or config effects could not be decoded in full locally. Non-acknowledgeable. */
    data class IncompleteDecode(
        val unknownCount: Int,
        val detail: String = "This proposal contains instructions this device cannot decode in full.",
    ) : SignBlock {
        override val message: String = "$detail Nothing to sign."
    }

    /** Live wallet session does not offer sign-only (`solana:signTransactions`) for Approve, Execute or ApproveAndExecute. Non-acknowledgeable. */
    data object WalletCannotSignOnly : SignBlock {
        override val message: String = SignRules.WALLET_CANNOT_SIGN_ONLY_MESSAGE
    }

    /**
     * A stored pending submission record covering this action (or the pending store itself) could
     * not be read in full. Non-acknowledgeable: blocks starting a new wallet session until
     * signature status on both independent RPC endpoints decides any recovered signature.
     */
    data class PendingSubmissionUnreadable(
        val detail: String,
        val signature: Sig? = null,
        val pendingSigner: Address? = null,
    ) : SignBlock {
        override val message: String = "$detail Check again before signing."
    }

    /** Proposal state or member permissions do not permit this action right now. */
    data class ActionUnavailable(
        val reason: ActionUnavailableReason,
        override val message: String,
    ) : SignBlock
}

/** State of the hold-to-confirm control inside [SignUiState]. */
enum class HoldUiPhase {
    Locked,
    Idle,
    Holding,
    Completed,
}

/**
 * Immutable hold-to-confirm UI state.
 *
 * [enabled] is true only when [SignPhase.Ready] holds, both endpoints matched, any execute gate
 * passed, and any required acknowledgement has been checked.
 */
data class HoldState(
    val phase: HoldUiPhase,
    val progress: Float,
    val durationMs: Long,
    val longHold: Boolean,
    val danger: Boolean,
    val enabled: Boolean,
    val label: String,
    val accessibleLabel: String,
) {
    init {
        require(progress in 0f..1f) { "Hold progress must be in 0..1, got $progress" }
        require(durationMs > 0L) { "Hold duration must be positive, got $durationMs" }
    }

    companion object {
        fun locked(
            action: SignFlowAction? = null,
            index: U64? = null,
            longHold: Boolean = false,
            danger: Boolean = false,
            anyway: Boolean = false,
        ): HoldState {
            val duration = if (longHold) SignRules.HOLD_DURATION_LONG_MS else SignRules.HOLD_DURATION_NORMAL_MS
            val verb = action?.holdVerb ?: "confirm"
            val idle = if (anyway) "Hold to $verb anyway" else "Hold to $verb"
            val accessible = if (index != null) "Hold to $verb proposal ${index.value}" else idle
            return HoldState(
                phase = HoldUiPhase.Locked,
                progress = 0f,
                durationMs = duration,
                longHold = longHold,
                danger = danger,
                enabled = false,
                label = idle,
                accessibleLabel = accessible,
            )
        }
    }
}

/** Immutable warning acknowledgement gate state. Never unlocks an endpoint mismatch or failed execute check. */
data class AcknowledgementState(
    val required: Boolean = false,
    val acknowledged: Boolean = false,
    val prompt: String = "I read the warning above",
)

/** Connected signer shown on the S11 key line. */
data class SignerInfo(
    val address: Address,
    val walletLabel: String,
    val shortAddress: String = SignRules.shortAddress(address.value),
)

/** One decoded action paired with its shared-table wording. */
data class RenderedAction(
    val action: DecodedAction,
    val description: Description,
    val requested: List<RequestedField>? = null,
)

/**
 * Proposal summary built solely from accounts read from two independent RPC endpoints and decoded
 * locally through chaincore.
 */
data class DecodedProposalSummary(
    val multisig: Address,
    val index: U64,
    val txKind: ProposalViewKind,
    val status: ProposalStatus,
    val stale: Boolean,
    val vaultIndex: Long?,
    val summaryTitle: String,
    val amountDisplay: String?,
    val fromDisplay: String?,
    val actions: List<RenderedAction>,
    val flags: List<RiskFlag>,
    val preApprovalSimulation: SimulationCheck?,
    val executeCheck: SimulationCheck?,
    val approvedCount: Int,
    val rejectedCount: Int,
    val cancelledCount: Int,
    val threshold: Int,
    val voterCount: Int,
    val timeLockSec: Long,
    val executableAtLocalMs: Long?,
    val endpoints: List<String>,
    val accountsMatch: Boolean,
    val settlesByKeeper: Boolean,
)

/** Status of one row in the S11 keeper settlement progress list. */
enum class SettlementStepStatus {
    Todo,
    Active,
    Done,
    Stop,
}

/** One row of the three-step S11 settlement display. */
data class SettlementStepUi(
    val id: String,
    val status: SettlementStepStatus,
    val label: String,
    val trailing: String? = null,
    val detail: String? = null,
)

/** Settlement tracking state shown after executing a keeper-settled venue proposal. */
data class SettlementUiState(
    val mode: SettleMode,
    val executeSignature: Sig,
    val executedAtMs: Long,
    val settlement: Settlement?,
    val expiresInMs: Long?,
    val polling: Boolean,
    val canRetryExecute: Boolean,
    val steps: List<SettlementStepUi>,
)

/** Decided or unsettled status of a submitted signed transaction read from both RPC endpoints. */
enum class PendingSendOutcome {
    /** Status could not be decided from both endpoints yet; ask again before starting another wallet session. */
    Unknown,

    /** Neither endpoint found the signature and both passed `lastValidBlockHeight`; a new attempt is allowed. */
    Expired,

    /** Both endpoints confirmed or finalized the transaction with an on-chain error; a new attempt is allowed. */
    FailedOnChain,
}

/** Terminal outcome of one signing attempt. */
sealed interface SignResultOutcome {
    data class Confirmed(
        val action: SignFlowAction,
        val resultWord: String,
        val signature: Sig,
        val confirmedAtMs: Long,
        val proposalAfter: DecodedProposalSummary?,
        val unlockRemainingMs: Long?,
        val settlement: SettlementUiState?,
        val executionCandidate: VerifiedProposalSnapshot? = null,
    ) : SignResultOutcome

    data class Failed(
        val headline: String,
        val message: String,
        val signature: Sig? = null,
        val retryable: Boolean = true,
        val unsettled: Boolean = false,
        val pendingOutcome: PendingSendOutcome? = null,
        val pendingSigner: Address? = null,
        val receiptState: SubmissionNotice.State? = null,
    ) : SignResultOutcome {
        /** True when this outcome describes another member's pending transaction rather than [connectedSigner]'s own attempt. */
        fun isOtherMember(connectedSigner: Address?): Boolean =
            pendingSigner != null && connectedSigner != null && pendingSigner != connectedSigner
    }
}

/** In-place phases of the S11 sign flow. */
sealed interface SignPhase {
    data object Idle : SignPhase
    data object Checking : SignPhase
    data class Ready(val changed: Boolean = false) : SignPhase
    data class Blocked(val block: SignBlock) : SignPhase
    data object Wallet : SignPhase
    data class Sending(
        val signature: Sig,
        val pendingSigner: Address? = null,
        val message: String? = null,
    ) : SignPhase {
        /** True when this in-flight transaction belongs to another member rather than [connectedSigner]. */
        fun isOtherMember(connectedSigner: Address?): Boolean =
            pendingSigner != null && connectedSigner != null && pendingSigner != connectedSigner
    }
    /** A previous or unassigned submission was checked without requesting a new transaction. */
    data class CheckedSubmission(
        val detail: String,
        val signature: Sig? = null,
        val otherOrUnknownSigner: Boolean = false,
    ) : SignPhase
    data class Result(val outcome: SignResultOutcome) : SignPhase
    data class Error(val message: String) : SignPhase
}

/**
 * The single immutable UI state exposed by [SignFlowStateHolder].
 *
 * The Material 3 sign sheet renders directly from this state and dispatches user
 * gestures through the holder's intent functions.
 */
data class SignUiState(
    val multisig: Address? = null,
    val proposalIndex: U64? = null,
    val action: SignFlowAction? = null,
    val phase: SignPhase = SignPhase.Idle,
    val proposal: DecodedProposalSummary? = null,
    val signer: SignerInfo? = null,
    val acknowledgement: AcknowledgementState = AcknowledgementState(),
    val hold: HoldState = HoldState.locked(),
    val executeCheckPassed: Boolean = false,
    val dismissible: Boolean = true,
    val sessionActive: Boolean = false,
    val walletSessionsCompleted: Int = 0,
    val feePreview: FeePreview? = null,
) {
    /** Convenience view of the active keeper settlement state when confirmed. */
    val settlement: SettlementUiState?
        get() = ((phase as? SignPhase.Result)?.outcome as? SignResultOutcome.Confirmed)?.settlement
}

/** Pure signing-flow rules shared across state holder, use-cases and tests. */
object SignRules {
    /** Normal hold duration (`motion.holdToConfirmMs`). */
    val HOLD_DURATION_NORMAL_MS: Long = KitMotion.HOLD_MS.toLong()

    /** Long hold duration (`motion.holdToConfirmLongMs`) for reject and after an acknowledgement. */
    val HOLD_DURATION_LONG_MS: Long = KitMotion.HOLD_LONG_MS.toLong()

    /** Prepared transactions older than this are re-read and rebuilt before opening the wallet. */
    const val PREPARED_FRESH_MS: Long = 20_000L

    const val WALLET_DECLINED_MESSAGE: String = "The wallet closed before signing."
    const val NETWORK_REFUSED_MESSAGE: String = "The network refused the transaction."
    const val WALLET_CANNOT_SIGN_ONLY_MESSAGE: String =
        "This wallet cannot sign without sending. Use another wallet."
    const val TRANSACTION_UNKNOWN_MESSAGE: String =
        "Transaction status is unknown. Check again."
    const val TRANSACTION_EXPIRED_MESSAGE: String =
        "The transaction expired before it landed. Try again."
    const val OTHER_MEMBER_EXECUTION_HEADLINE: String =
        "Another member is executing"
    const val OTHER_MEMBER_EXECUTION_EXPIRED_HEADLINE: String =
        "Another member's execution expired"
    const val OTHER_MEMBER_EXECUTION_FAILED_HEADLINE: String =
        "Another member's execution failed"

    fun otherMemberExecutionPendingMessage(member: Address): String =
        "Another member (${shortAddress(member.value)}) has an execution in flight. Checking status."

    fun otherMemberExecutionUnknownMessage(member: Address): String =
        "Another member (${shortAddress(member.value)}) submitted an execution whose status is unknown. Check again before executing."

    fun otherMemberExecutionExpiredMessage(member: Address): String =
        "Another member (${shortAddress(member.value)}) submitted an execution that expired. Try again to execute."

    fun otherMemberExecutionFailedMessage(member: Address): String =
        "Another member (${shortAddress(member.value)}) submitted an execution that failed on chain. Try again to execute."

    fun unreadablePendingDetail(conflict: PendingConflict.Unreadable, connectedSigner: Address?): String = when {
        conflict.wholeStoreCorrupt ->
            "Stored pending submission data on this device could not be read."
        conflict.pendingSigner != null && connectedSigner != null && conflict.pendingSigner != connectedSigner ->
            "Another member (${shortAddress(conflict.pendingSigner.value)}) has an execution record that could not be read in full."
        else -> conflict.reason
    }

    private val SETUP_KINDS = setOf("compute.budget", "token.account.create", "memo", "perp.account")
    private val QUIET_KINDS = setOf("compute.budget", "memo")
    private const val NBSP = '\u00A0'

    /** Evaluates whether [action] is open to [signer] right now on [snapshot] at local time [nowMs]. */
    fun blockFor(
        action: SignFlowAction,
        snapshot: VerifiedProposalSnapshot,
        signer: Address,
        nowMs: Long,
    ): SignBlock? {
        val view = snapshot.proposal
        if (view.kind == ProposalViewKind.V_batch) {
            return SignBlock.ActionUnavailable(
                ActionUnavailableReason.UnsupportedBatch,
                "Batch proposals are read only on Android. Nothing to sign.",
            )
        }
        if (view.status == ProposalStatus.V_executed) {
            return SignBlock.ActionUnavailable(
                ActionUnavailableReason.AlreadyExecuted,
                "Executed. Nothing to sign.",
            )
        }
        if (view.status == ProposalStatus.V_rejected || view.status == ProposalStatus.V_cancelled) {
            return SignBlock.ActionUnavailable(
                ActionUnavailableReason.AlreadyEnded,
                if (view.status == ProposalStatus.V_cancelled) "Proposal cancelled." else "Proposal rejected.",
            )
        }

        val isVoter = signer in snapshot.voters
        val isExecutor = signer in snapshot.executors

        return when (action) {
            SignFlowAction.Approve, SignFlowAction.Reject -> {
                if (!isVoter) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotVoter,
                        "Your key cannot vote on this squadron. Nothing to sign.",
                    )
                }
                if (view.stale) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.StaleProposal,
                        "Stale. A settings change replaced this proposal. Nothing to sign.",
                    )
                }
                if (view.status != ProposalStatus.V_active) {
                    return if (view.status == ProposalStatus.V_approved && signer in view.approved) {
                        SignBlock.ActionUnavailable(
                            ActionUnavailableReason.AlreadyApproved,
                            waitingMessage(view.threshold.toInt(), view.approved.size),
                        )
                    } else {
                        SignBlock.ActionUnavailable(
                            ActionUnavailableReason.NotOpenForVotes,
                            "This proposal is not open for votes. Nothing to sign.",
                        )
                    }
                }
                if (action == SignFlowAction.Approve && signer in view.approved) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.AlreadyApproved,
                        waitingMessage(view.threshold.toInt(), view.approved.size),
                    )
                }
                if (action == SignFlowAction.Reject && signer in view.rejected) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.AlreadyRejected,
                        "You rejected this proposal. Nothing to sign.",
                    )
                }
                if (action.requiresCompleteDecode && hasIncompleteDecode(snapshot)) {
                    return incompleteDecodeBlock(snapshot)
                }
                null
            }

            SignFlowAction.Cancel -> {
                if (!isVoter) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotVoter,
                        "Your key cannot vote on this squadron. Nothing to sign.",
                    )
                }
                if (view.status != ProposalStatus.V_approved) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotApproved,
                        "Only an approved proposal can run or be cancelled. Nothing to sign.",
                    )
                }
                if (signer in view.cancelled) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.AlreadyCancelled,
                        "You voted to cancel. Nothing to sign.",
                    )
                }
                null
            }

            SignFlowAction.Execute -> {
                if (!isExecutor) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotExecutor,
                        "Your key cannot execute for this squadron. Nothing to sign.",
                    )
                }
                if (view.status != ProposalStatus.V_approved) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotApproved,
                        "Only an approved proposal can run or be cancelled. Nothing to sign.",
                    )
                }
                if (view.kind == ProposalViewKind.V_config && view.stale) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.StaleProposal,
                        "Stale. A settings change replaced this proposal. Nothing to sign.",
                    )
                }
                if (hasIncompleteDecode(snapshot)) {
                    return incompleteDecodeBlock(snapshot)
                }
                val releaseAtChainMs = view.statusAt + snapshot.timeLockSec * 1000L
                val estimatedChainNowMs = snapshot.chainTimeAt(nowMs)
                if (estimatedChainNowMs < releaseAtChainMs) {
                    val releaseAtLocalMs = snapshot.localTimeFor(releaseAtChainMs)
                    val remainingMs = (releaseAtChainMs - estimatedChainNowMs).coerceAtLeast(1L)
                    return SignBlock.TimeLocked(
                        releaseAtLocalMs = releaseAtLocalMs,
                        remainingMs = remainingMs,
                    )
                }
                null
            }

            SignFlowAction.ApproveAndExecute -> {
                if (!isVoter) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotVoter,
                        "Your key cannot vote on this squadron. Nothing to sign.",
                    )
                }
                if (!isExecutor) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotExecutor,
                        "Your key cannot execute for this squadron. Nothing to sign.",
                    )
                }
                if (snapshot.timeLockSec != 0L) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NeedsTimeLockZero,
                        "Approve and execute needs a time lock of 0. Nothing to sign.",
                    )
                }
                if (view.stale) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.StaleProposal,
                        "Stale. A settings change replaced this proposal. Nothing to sign.",
                    )
                }
                if (view.status != ProposalStatus.V_active) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotOpenForVotes,
                        "This proposal is not open for votes. Nothing to sign.",
                    )
                }
                if (signer in view.approved) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.AlreadyApproved,
                        waitingMessage(view.threshold.toInt(), view.approved.size),
                    )
                }
                if (view.approved.size + 1 < view.threshold.toInt()) {
                    return SignBlock.ActionUnavailable(
                        ActionUnavailableReason.NotFinalApproval,
                        "Approve and execute needs your approval to be the last one. Nothing to sign.",
                    )
                }
                if (hasIncompleteDecode(snapshot)) {
                    return incompleteDecodeBlock(snapshot)
                }
                null
            }
        }
    }

    /** True when the device-verified proposal contains any undecoded instruction or incomplete decode marker. */
    fun hasIncompleteDecode(snapshot: VerifiedProposalSnapshot): Boolean =
        hasIncompleteDecode(snapshot.proposal)

    fun hasIncompleteDecode(proposal: ProposalView): Boolean =
        proposal.actions.isEmpty() || proposal.actions.any { it is DecodedActionUnknown } ||
            proposal.flags.any { it.code == RiskCode.V_UNKNOWN_PROGRAM }

    fun incompleteDecodeBlock(snapshot: VerifiedProposalSnapshot): SignBlock.IncompleteDecode {
        val unknownActions = snapshot.proposal.actions.count { it is DecodedActionUnknown }
        val count = maxOf(
            unknownActions,
            snapshot.proposal.flags.count { it.code == RiskCode.V_UNKNOWN_PROGRAM },
        )
        val detail = when {
            snapshot.proposal.kind == ProposalViewKind.V_config ->
                "This settings proposal could not be verified in full from both endpoints."
            unknownActions == 1 ->
                "This proposal contains an instruction this device cannot decode in full."
            else ->
                "This proposal contains instructions this device cannot decode in full."
        }
        return SignBlock.IncompleteDecode(unknownCount = count, detail = detail)
    }

    /** True when the proposal requires "I read the warning above" before signing [action]. */
    fun needsAcknowledgement(
        action: SignFlowAction,
        snapshot: VerifiedProposalSnapshot,
        projection: ProposalView? = null,
    ): Boolean {
        if (action == SignFlowAction.Reject || action == SignFlowAction.Cancel) return false
        if (paymentReview(snapshot.proposal.actions)?.needsCare == true) return true
        val combinedFlags = mergedFlags(snapshot.proposal.flags, projection?.flags)
        if (combinedFlags.any { it.severity == Severity.V_danger || it.code == RiskCode.V_AGENT_CONFIG_PROPOSAL }) {
            return true
        }
        val preApprovalSim = snapshot.proposal.simulation ?: projection?.simulation
        if (preApprovalSim?.verdict == SimulationCheckVerdict.V_contradicted) return true
        return snapshot.proposal.kind == ProposalViewKind.V_config
    }

    /** Long hold for reject and whenever an acknowledgement gate applies; execute without warnings uses normal hold. */
    fun isLongHold(action: SignFlowAction, requiresAcknowledgement: Boolean): Boolean =
        action == SignFlowAction.Reject || requiresAcknowledgement

    fun isDangerHold(action: SignFlowAction, requiresAcknowledgement: Boolean): Boolean =
        action == SignFlowAction.Reject ||
            (requiresAcknowledgement && (action == SignFlowAction.Approve || action == SignFlowAction.ApproveAndExecute))

    fun settlesByKeeper(actions: List<DecodedAction>): Boolean = actions.any { action ->
        (action is DecodedActionPerpOpen && action.settle == SettleMode.V_keeper) ||
            (action is DecodedActionPerpClose && action.settle == SettleMode.V_keeper)
    }

    fun mainAction(actions: List<DecodedAction>): DecodedAction? =
        actions.firstOrNull { it.kind !in SETUP_KINDS } ?: actions.firstOrNull()

    fun summaryOf(actions: List<DecodedAction>, renderer: WordingRenderer = WordingRenderer()): String {
        paymentReview(actions)?.heading?.let { return it }
        val main = mainAction(actions) ?: return "No actions"
        val more = actions.count { it !== main && it.kind !in QUIET_KINDS }
        val title = renderer.describe(main.forDisplay()).title
        return if (more == 0) title else "$title, and $more more ${if (more == 1) "action" else "actions"}"
    }

    /**
     * Exact decimal representation with every significant digit preserved and at least [minPlaces]
     * fractional digits. Pure string manipulation: never converts money to binary floating point.
     */
    fun exactFigure(exactValue: String, minPlaces: Int): String {
        val negative = exactValue.startsWith("-")
        val unsigned = if (negative) exactValue.substring(1) else exactValue
        val dot = unsigned.indexOf('.')
        val rawWhole = if (dot >= 0) unsigned.substring(0, dot) else unsigned
        val rawFrac = if (dot >= 0) unsigned.substring(dot + 1) else ""
        val frac = if (rawFrac.length < minPlaces) rawFrac.padEnd(minPlaces, '0') else rawFrac
        val isZero = rawWhole.all { it == '0' } && frac.all { it == '0' }
        val groupedWhole = groupThousands(rawWhole)
        val prefix = if (negative && !isZero) "\u2212" else ""
        return if (frac.isEmpty()) "$prefix$groupedWhole" else "$prefix$groupedWhole.$frac"
    }

    fun amountOf(actions: List<DecodedAction>): String? {
        val payments = paymentReview(actions)
        if (payments != null) {
            val total = payments.totalExact ?: return null
            return formatAssetAmount(total, payments.lines.first().asset)
        }
        val main = mainAction(actions) ?: return null
        return when (main) {
            is DecodedActionSwap -> formatAssetAmount(main.sellAmount.value, main.sell)
            is DecodedActionPerpOpen -> formatPerpAmount(main.market, main.side, main.sizeBase?.value, main.sizeUsd?.value)
            is DecodedActionPerpClose -> formatPerpAmount(main.market, main.side, main.sizeBase?.value, main.sizeUsd?.value)
            is DecodedActionPerpCollateral -> formatAssetAmount(main.amount.value, main.asset)
            else -> null
        }
    }

    /** Builds the immutable [DecodedProposalSummary] from a verified device read. */
    fun toSummary(
        snapshot: VerifiedProposalSnapshot,
        executeCheck: SimulationCheck? = null,
        projection: ProposalView? = null,
        renderer: WordingRenderer = WordingRenderer(),
    ): DecodedProposalSummary {
        val view = snapshot.proposal
        val recorded = view.isRecordedSettings()
        val renderedActions = if (recorded) snapshot.recordedSettings(renderer) else view.actions.map { original ->
            val action = original.forDisplay()
            RenderedAction(action, renderer.describe(action))
        }
        val executableAt = view.executableAt
        val executableAtLocalMs = if (view.status == ProposalStatus.V_approved && executableAt != null) {
            snapshot.localTimeFor(executableAt)
        } else {
            null
        }
        return DecodedProposalSummary(
            multisig = view.multisig,
            index = view.index,
            txKind = view.kind,
            status = view.status,
            stale = view.stale,
            vaultIndex = view.vaultIndex,
            summaryTitle = when {
                !recorded -> summaryOf(view.actions, renderer)
                renderedActions.isEmpty() -> "Settings details unavailable"
                else -> "Original settings request"
            },
            amountDisplay = if (recorded) null else amountOf(view.actions),
            fromDisplay = if (recorded) null else view.vaultIndex?.let { "Vault $it" },
            actions = renderedActions,
            flags = mergedFlags(view.flags, projection?.flags),
            preApprovalSimulation = view.simulation ?: projection?.simulation,
            executeCheck = executeCheck ?: view.executeCheck,
            approvedCount = view.approved.size,
            rejectedCount = view.rejected.size,
            cancelledCount = if (view.status == ProposalStatus.V_approved) snapshot.cancellationVotes
                else view.cancelled.size,
            threshold = view.threshold.toInt(),
            voterCount = snapshot.voters.size,
            timeLockSec = snapshot.timeLockSec,
            executableAtLocalMs = executableAtLocalMs,
            endpoints = view.read.endpoints,
            accountsMatch = view.read.match,
            settlesByKeeper = settlesByKeeper(view.actions),
        )
    }

    /** Slots can advance, but no message, vote, role, lookup address or verified account may drift. */
    fun sameShown(a: VerifiedProposalSnapshot, b: VerifiedProposalSnapshot): Boolean {
        val original = a.proposal.read
        val fresh = b.proposal.read
        if (!original.match || !fresh.match || original.endpoints != fresh.endpoints ||
            original.endpoints.distinct().size != 2 || fresh.accounts.size != original.accounts.size
        ) return false
        val accounts = fresh.accounts.associateBy { it.address }
        if (accounts.size != fresh.accounts.size || original.accounts.distinctBy { it.address }.size != accounts.size) {
            return false
        }
        return original.accounts.all { first ->
            val latest = accounts[first.address]
            latest != null && latest.dataHash == first.dataHash && latest.slot >= first.slot
        } && a.proposal.copy(read = fresh) == b.proposal &&
            a.payload.contentEquals(b.payload) &&
            a.transactionAccountBytes.contentEquals(b.transactionAccountBytes) &&
            a.voters == b.voters && a.executors == b.executors && a.members == b.members &&
            a.timeLockSec == b.timeLockSec && a.configActions == b.configActions &&
            a.lookupTables.map { it.key to it.addresses } == b.lookupTables.map { it.key to it.addresses }
    }

    /** Computes the three S11 keeper settlement step rows from the contract [Settlement]. */
    fun buildSettlementUi(
        executeSignature: Sig,
        executedAtMs: Long,
        settlement: Settlement?,
        nowMs: Long,
        polling: Boolean,
    ): SettlementUiState {
        val pending = settlement as? SettlementPending
        val expiresInMs = pending?.let { (it.expiresAt - nowMs).coerceAtLeast(0L) }
        val keeperStatus = if (settlement == null || settlement is SettlementPending) {
            SettlementStepStatus.Active
        } else {
            SettlementStepStatus.Done
        }
        val requestAddress = when (settlement) {
            is SettlementPending -> settlement.request
            is SettlementRefundPending -> settlement.request
            else -> null
        }

        val step1 = SettlementStepUi(
            id = "s11-step-request",
            status = SettlementStepStatus.Done,
            label = "Request sent",
            detail = "execute ${shortAddress(executeSignature.value)}",
        )
        val step2 = SettlementStepUi(
            id = "s11-step-keeper",
            status = keeperStatus,
            label = "Waiting for keeper",
            trailing = expiresInMs?.let { "expires in ${formatCountdown(it)}" },
            detail = requestAddress?.let { "request ${shortAddress(it.value)}" },
        )
        val step3 = when (settlement) {
            null, is SettlementPending -> SettlementStepUi(
                id = "s11-step-fill",
                status = SettlementStepStatus.Todo,
                label = "Filled",
                detail = "The position changes when a keeper fills the request.",
            )
            is SettlementFilled -> SettlementStepUi(
                id = "s11-step-fill",
                status = SettlementStepStatus.Done,
                label = "Filled",
                detail = settlement.fillSig?.let { "fill ${shortAddress(it.value)}" },
            )
            is SettlementRefundPending -> SettlementStepUi(
                id = "s11-step-fill",
                status = SettlementStepStatus.Active,
                label = "Refund pending",
            )
            is SettlementRefunded -> SettlementStepUi(
                id = "s11-step-fill",
                status = SettlementStepStatus.Done,
                label = "Refunded",
                detail = settlement.refundSig?.let { "${settlement.reason} refund ${shortAddress(it.value)}" }
                    ?: settlement.reason,
            )
            is SettlementFailed -> SettlementStepUi(
                id = "s11-step-fill",
                status = SettlementStepStatus.Stop,
                label = "Failed",
                detail = settlement.code,
            )
        }
        val canRetryExecute = (settlement as? SettlementFailed)?.retryable == true
        return SettlementUiState(
            mode = SettleMode.V_keeper,
            executeSignature = executeSignature,
            executedAtMs = executedAtMs,
            settlement = settlement,
            expiresInMs = expiresInMs,
            polling = polling,
            canRetryExecute = canRetryExecute,
            steps = listOf(step1, step2, step3),
        )
    }

    fun buildHoldState(
        action: SignFlowAction,
        index: U64,
        phase: HoldUiPhase,
        progress: Float,
        enabled: Boolean,
        requiresAcknowledgement: Boolean,
    ): HoldState {
        val longHold = isLongHold(action, requiresAcknowledgement)
        val danger = isDangerHold(action, requiresAcknowledgement)
        val durationMs = if (longHold) HOLD_DURATION_LONG_MS else HOLD_DURATION_NORMAL_MS
        val idleLabel = if (requiresAcknowledgement) {
            "Hold to ${action.holdVerb} anyway"
        } else {
            "Hold to ${action.holdVerb}"
        }
        val label = when (phase) {
            HoldUiPhase.Locked, HoldUiPhase.Idle -> idleLabel
            HoldUiPhase.Holding -> "Keep holding"
            HoldUiPhase.Completed -> "Opening wallet"
        }
        return HoldState(
            phase = phase,
            progress = if (phase == HoldUiPhase.Locked || phase == HoldUiPhase.Idle) 0f else progress.coerceIn(0f, 1f),
            durationMs = durationMs,
            longHold = longHold,
            danger = danger,
            enabled = enabled,
            label = label,
            accessibleLabel = "Hold to ${action.holdVerb} proposal ${index.value}",
        )
    }

    fun formatCountdown(remainingMs: Long): String {
        val totalSeconds = if (remainingMs <= 0L) 0L else (remainingMs + 999L) / 1000L
        val hours = totalSeconds / 3600L
        val minutes = (totalSeconds % 3600L) / 60L
        val seconds = totalSeconds % 60L
        return if (hours > 0L) {
            "%d:%02d:%02d".format(hours, minutes, seconds)
        } else {
            "%d:%02d".format(minutes, seconds)
        }
    }

    fun shortAddress(value: String): String =
        if (value.length > 10) "${value.take(4)}\u2026${value.takeLast(4)}" else value

    private fun waitingMessage(threshold: Int, approvedCount: Int): String {
        val more = (threshold - approvedCount).coerceAtLeast(0)
        return if (more == 1) {
            "You approved. Waiting on 1 more."
        } else {
            "You approved. Waiting on $more more."
        }
    }

    private fun mergedFlags(primary: List<RiskFlag>, extra: List<RiskFlag>?): List<RiskFlag> {
        if (extra.isNullOrEmpty()) return primary
        // A more severe advisory with the same code must still require the full long hold.
        // Keep each device finding intact, including its evidence and enforcement.
        return primary + extra.filter { it !in primary }.distinct()
    }

    private fun formatAssetAmount(amount: String, asset: AssetRef): String {
        val symbol = asset.symbol ?: if (asset.mint.value == "SOL") "SOL" else shortAddress(asset.mint.value)
        val places = tokenPlaces(symbol, asset.decimals)
        return "${exactFigure(amount, places)}$NBSP$symbol"
    }

    private fun formatPerpAmount(market: String, side: Side, sizeBase: String?, sizeUsd: String?): String? {
        val sideWord = if (side == Side.V_long) "long" else "short"
        val base = market.removeSuffix("-PERP")
        return when {
            sizeBase != null -> "${exactFigure(sizeBase, tokenPlaces(base, 9L))}$NBSP$base$NBSP$sideWord"
            sizeUsd != null -> "\$${exactFigure(sizeUsd, 2)}$NBSP$sideWord"
            else -> null
        }
    }

    private fun tokenPlaces(symbol: String, decimals: Long): Int = when (symbol) {
        "USDC", "USDT", "SOL" -> 2
        "BTC", "ETH" -> 4
        else -> decimals.coerceIn(0L, 4L).toInt()
    }

    private fun groupThousands(digits: String): String {
        if (digits.length <= 3) return digits
        val out = StringBuilder(digits.length + digits.length / 3)
        val first = digits.length % 3
        if (first > 0) {
            out.append(digits, 0, first)
            if (first < digits.length) out.append(',')
        }
        var index = first
        while (index < digits.length) {
            out.append(digits, index, index + 3)
            index += 3
            if (index < digits.length) out.append(',')
        }
        return out.toString()
    }
}
