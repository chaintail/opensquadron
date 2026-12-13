package com.opensquadron.app.feature.sign

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.SimulationCheckVerdict

internal fun SignFlowAction.explanation(keeper: Boolean): String = when (this) {
    SignFlowAction.Approve -> "Adds your approval. Execution needs a separate signature after the threshold and any time lock."
    SignFlowAction.Reject -> "Records a vote against the proposal. It ends if enough members reject it. No vault actions run."
    SignFlowAction.Cancel -> "Votes to cancel an approved proposal. It can still execute until cancellation reaches the threshold."
    SignFlowAction.Execute -> if (keeper) {
        "Sends the approved request on-chain. A keeper must still fill it."
    } else "Runs the approved instructions on-chain. This action can change balances or permissions."
    SignFlowAction.ApproveAndExecute -> "Approve first, then review execution separately."
}

private fun SignFlowAction.verb() = when (this) {
    SignFlowAction.Approve -> HoldVerb.Approve
    SignFlowAction.Reject -> HoldVerb.Reject
    SignFlowAction.Cancel -> HoldVerb.Cancel
    SignFlowAction.Execute -> HoldVerb.Execute
    SignFlowAction.ApproveAndExecute -> null
}

internal fun SignBlock.explanation(): String = when (this) {
    is SignBlock.EndpointMismatch -> DISAGREEMENT
    is SignBlock.ExecuteCheckFailed -> if (canRepropose) {
        "The price moved outside the approved range. Create a new proposal to change the limit."
    } else "Execution simulation failed. Check the balance, accounts and proposal before trying again."
    is SignBlock.VerificationRefused -> when (code) {
        "changed" -> "The proposal or squadron changed. Review the latest details."
        "sessionChanged" -> "Your wallet or session changed. Review with the current account."
        "unavailable" -> UNAVAILABLE
        else -> "This device could not verify the transaction against the reviewed instructions."
    }
    is SignBlock.PendingSubmissionUnreadable -> "A previous submission needs to be checked before signing again."
    else -> message
}

@Composable
internal fun SignSheet(
    state: SignUiState,
    reviewed: ProposalReview?,
    close: () -> Unit,
    acknowledge: (Boolean) -> Unit,
    completedHold: () -> Unit,
    retry: () -> Unit,
    refreshSettlement: () -> Unit,
    checkExecution: (VerifiedProposalSnapshot) -> Unit,
) {
    val title = "Proposal #${state.proposalIndex?.value.orEmpty()}"
    // Start each phase at the top, including a refusal after a long warning review.
    key(state.phase::class, state.action) {
        OsSheet(
            open = true, onClose = close, label = title, title = title,
            dismissible = state.dismissible && !state.sessionActive,
            modifier = Modifier.testTag("s11"),
        ) {
            SignContent(state, reviewed, close, acknowledge, completedHold, retry, refreshSettlement, checkExecution)
        }
    }
}

@Composable
internal fun SignContent(
    state: SignUiState,
    reviewed: ProposalReview?,
    close: () -> Unit,
    acknowledge: (Boolean) -> Unit,
    completedHold: () -> Unit,
    retry: () -> Unit,
    refreshSettlement: () -> Unit,
    checkExecution: (VerifiedProposalSnapshot) -> Unit,
) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        when (val phase = state.phase) {
            SignPhase.Idle -> Unit
            SignPhase.Checking -> Progress("Checking proposal", "Reading both RPCs and verifying this transaction.")
            SignPhase.Wallet -> Progress("Confirm in your wallet", "Rechecking permissions before opening your wallet.")
            is SignPhase.Sending -> {
                Progress("Checking confirmation", if (phase.isOtherMember(state.signer?.address)) {
                    "Another member submitted an execution. Checking both RPCs."
                } else "Waiting for both RPCs. There’s no need to sign again.")
                if (phase.pendingSigner == null || phase.pendingSigner == state.signer?.address) {
                    KeyText(phase.signature.value, full = true)
                }
            }
            is SignPhase.Ready -> {
                val action = state.action
                val summary = state.proposal
                val signer = state.signer
                val fee = state.feePreview
                if (phase.changed || reviewed == null || action == null || action.verb() == null ||
                    !reviewed.allows(action, System.currentTimeMillis()) ||
                    summary == null || signer == null || fee == null || !summary.accountsMatch ||
                    summary.multisig != reviewed.target.multisig || summary.index != reviewed.target.index
                ) {
                    Message("The review is out of date. Reopen the proposal before signing.")
                    ReturnToDetail(close)
                } else {
                    ReviewTransaction(state, action, summary, reviewed, signer, fee, acknowledge, completedHold)
                }
            }
            is SignPhase.Blocked -> {
                Heading("Signing paused")
                val reason = phase.block
                if (reason is SignBlock.TimeLocked) Note(reason.explanation()) else Message(reason.explanation())
                if (reason is SignBlock.EndpointMismatch) {
                    reason.endpoints.forEach { Note(rpcHost(it)) }
                }
                if (reason is SignBlock.PendingSubmissionUnreadable) {
                    if (reason.pendingSigner != null && reason.pendingSigner == state.signer?.address) {
                        reason.signature?.let { KeyText(it.value, full = true) }
                    }
                    OsButton("Check again", retry, wide = true)
                }
                ReturnToDetail(close)
            }
            is SignPhase.Error -> {
                Heading("Couldn’t verify the transaction")
                val message = when {
                    phase.message.contains("preview changed") -> "The simulation changed. Review the proposal again."
                    phase.message.contains("429") -> RATE_LIMIT
                    else -> "Refresh the proposal and check your RPC settings. No transaction was sent."
                }
                Message(message)
                ReturnToDetail(close)
            }
            is SignPhase.CheckedSubmission -> {
                Heading("Submission checked")
                Note(phase.detail)
                if (!phase.otherOrUnknownSigner) phase.signature?.let { Receipt(it) }
                ReturnToDetail(close)
            }
            is SignPhase.Result -> {
                val failed = phase.outcome as? SignResultOutcome.Failed
                val multisig = state.multisig
                val index = state.proposalIndex
                if (failed?.unsettled == true && multisig != null && index != null) {
                    Note("Proposal #${index.value} · Mainnet")
                    Note("Keep this public link to return to this proposal. It contains no wallet or receipt details.")
                    KeyText(AppLink.Proposal(multisig, index).httpsUri(), Modifier.testTag("submission-return-link"), full = true)
                }
                SignResult(phase.outcome, state.signer, close, retry, refreshSettlement, checkExecution)
            }
        }
    }
}

@Composable
internal fun ReturnToDetail(close: () -> Unit) {
    OsButton("Back to proposal", close, wide = true, tone = ButtonTone.Secondary)
}

@Composable
private fun Progress(title: String, detail: String) {
    Heading(title)
    Note(detail)
    LinearProgressIndicator(Modifier.fillMaxWidth())
}

@Composable
private fun ReviewTransaction(
    state: SignUiState,
    action: SignFlowAction,
    summary: DecodedProposalSummary,
    review: ProposalReview,
    signer: SignerInfo,
    fee: FeePreview,
    acknowledge: (Boolean) -> Unit,
    completedHold: () -> Unit,
) {
    val verb = action.verb() ?: return
    val check = if (action.executesProposal) summary.executeCheck else summary.preApprovalSimulation
    Text("${action.placard} proposal", style = MaterialTheme.typography.headlineSmall)
    val replacedSettings = summary.stale && summary.txKind == ProposalViewKind.V_config
    val explanation = if (replacedSettings && action == SignFlowAction.Cancel)
        "This settings proposal can no longer execute. A cancellation vote can still be recorded."
    else action.explanation(summary.settlesByKeeper)
    Text(explanation, style = MaterialTheme.typography.bodyLarge)
    if (action == SignFlowAction.Cancel || action.executesProposal) {
        if (summary.stale && summary.txKind == ProposalViewKind.V_vault) {
            Message("Earlier settings applied at approval. This vault proposal can still execute under the current time lock.")
        }
        Note("${summary.cancelledCount} of ${summary.threshold} cancellation votes from current members.")
        if (action.executesProposal && summary.cancelledCount > 0) {
            Message("Members have voted to cancel. Execution can still go through unless cancellation is confirmed first.")
        }
    } else {
        Note("${summary.approvedCount} of ${summary.threshold} approvals · ${summary.timeLockSec}s time lock")
        if (action == SignFlowAction.Reject) {
            Note("${summary.rejectedCount} of ${review.proposal.rejectCutoff} rejection votes.")
            if (signer.address in review.proposal.approved) Note("This vote replaces your approval.")
        } else if (signer.address in review.proposal.rejected) Note("This vote replaces your rejection.")
    }
    Note("Squadron")
    KeyText(summary.multisig.value, full = true)
    HorizontalDivider()
    Heading(summary.summaryTitle)
    val payments = paymentReview(review.proposal.actions)
    summary.amountDisplay?.let {
        if (payments?.heading != null) Note("Transfer total")
        Text(it, style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.primary)
    }
    summary.fromDisplay?.let { Note(it) }
    payments?.notes?.forEach { Note(it) }
    DecodedInstructions(summary.actions)
    if (!replacedSettings && summary.txKind == ProposalViewKind.V_config) {
        Message("This proposal changes squadron settings. Check each permission and threshold before signing.")
    }
    if (summary.flags.isNotEmpty()) WarningPanel(summary.flags, recordedSettings = replacedSettings)
    if (action.executesProposal) {
        if (check?.verdict == SimulationCheckVerdict.V_confirmed && state.executeCheckPassed) {
            Message("Execution simulation passed on this device.", problem = false)
        } else Message("Execution simulation has not passed.")
    } else if (check != null) SimulationPanel(check, summary.settlesByKeeper)
    if (check != null && check.diffs.isNotEmpty()) ChangesPanel(check.diffs)
    HorizontalDivider()
    Heading("Signing account")
    Note(readableLabel(signer.walletLabel, 64))
    KeyText(signer.address.value, full = true)
    Text("Estimated fee · ${Fmt.rawToExact(fee.estimatedLamports.toString(), 9)} SOL",
        style = MaterialTheme.typography.titleMedium)
    Note("Paid by this account · ${fee.priorityLamports} lamports priority fee · ${fee.computeUnits} compute units")
    Note("Verified on ${summary.endpoints.joinToString(" and ") { rpcHost(it) }}")
    var raw by remember(review) { mutableStateOf(false) }
    TextButton(onClick = { raw = !raw }) { Text(if (raw) "Hide raw instructions" else "Show raw instructions") }
    if (raw) RawInstructions(review)
    if (state.acknowledgement.required) {
        AckRow(state.acknowledgement.acknowledged, acknowledge, Modifier.testTag("sign-ack"))
    }
    val ready = state.hold.enabled && !state.sessionActive &&
        (!state.acknowledgement.required || state.acknowledgement.acknowledged) &&
        (!action.executesProposal || state.executeCheckPassed)
    HoldToConfirm(
        verb = verb, objectName = "proposal ${summary.index.value}", onConfirm = completedHold,
        long = state.hold.longHold, danger = state.hold.danger, enabled = ready,
        anyway = state.acknowledgement.required && state.acknowledgement.acknowledged,
        modifier = Modifier.fillMaxWidth().testTag("sign-hold"),
    )
}
