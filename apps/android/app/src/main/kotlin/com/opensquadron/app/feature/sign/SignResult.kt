package com.opensquadron.app.feature.sign

import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.*

/** Confirmation of a successful ballot and confirmation of a terminal proposal are distinct. */
private fun DecodedProposalSummary?.verifiedStatus(): ProposalStatus? =
    this?.takeIf { it.accountsMatch && it.endpoints.size == 2 && it.endpoints.distinct().size == 2 }?.status

internal fun SignFlowAction.completedWord(after: DecodedProposalSummary?): String = when {
    this == SignFlowAction.Reject && after.verifiedStatus() == ProposalStatus.V_rejected -> "Rejected"
    this == SignFlowAction.Cancel && after.verifiedStatus() == ProposalStatus.V_cancelled -> "Cancelled"
    else -> resultWord
}

internal fun SignResultOutcome.Confirmed.heading() = when (action) {
    SignFlowAction.Approve -> "Approval recorded"
    SignFlowAction.Reject -> if (proposalAfter.verifiedStatus() == ProposalStatus.V_rejected) "Proposal rejected" else "Rejection vote recorded"
    SignFlowAction.Cancel -> if (proposalAfter.verifiedStatus() == ProposalStatus.V_cancelled) "Proposal cancelled" else "Cancellation vote recorded"
    SignFlowAction.Execute, SignFlowAction.ApproveAndExecute ->
        if (settlement == null) "Execution confirmed" else "Request sent"
}

internal fun SignResultOutcome.Confirmed.detail(): String {
    val status = proposalAfter.verifiedStatus()
    val unlock = unlockRemainingMs ?: 0L
    return when (action) {
        SignFlowAction.Approve -> when {
            status == ProposalStatus.V_executed -> "Your approval was recorded. The proposal has since been executed."
            status == ProposalStatus.V_cancelled -> "The squadron has since cancelled this proposal."
            status == ProposalStatus.V_rejected -> "The squadron has since rejected this proposal."
            status != ProposalStatus.V_approved -> "Your vote is confirmed. Execution requires a separate signature."
            unlock > 0 -> "The threshold is met. Execution unlocks in ${SignRules.formatCountdown(unlock)}."
            else -> "The threshold is met. An executor must sign separately to run this proposal."
        }
        SignFlowAction.Reject -> if (status == ProposalStatus.V_rejected) {
            "The proposal reached its rejection threshold."
        } else "This vote did not run any vault instructions. Check the current proposal status."
        SignFlowAction.Cancel -> when (status) {
            ProposalStatus.V_cancelled -> "Both providers confirmed cancellation. This proposal can no longer execute."
            ProposalStatus.V_executed -> "The proposal executed before enough members voted to cancel it."
            ProposalStatus.V_approved -> {
                val current = requireNotNull(proposalAfter)
                val count = "${current.cancelledCount} of ${current.threshold} cancellation votes from current members."
                if (current.stale && current.txKind == ProposalViewKind.V_config) {
                    "$count A settings change already prevents execution."
                } else "$count A vote doesn’t pause execution. An executor can still act once the time lock ends."
            }
            else -> "The vote was confirmed. The latest proposal status is unavailable. It may still execute, so check again."
        }
        SignFlowAction.Execute, SignFlowAction.ApproveAndExecute -> if (settlement != null) {
            "The keeper request is on-chain. Check the fill status below."
        } else "The approved instructions ran on-chain."
    }
}

internal fun SignResultOutcome.Failed.safeDetail(): String = when {
    receiptState == SubmissionNotice.State.NoReceipt ->
        "The wallet may have sent this vote. No receipt arrived. Check the proposal on both RPCs before you act again."
    receiptState == SubmissionNotice.State.MemoryOnly ->
        "This device couldn’t save the receipt. Copy the signature before closing the app. Confirmation is still unknown."
    message.contains("OpenSquadron did not broadcast") ->
        "The wallet response was interrupted. OpenSquadron did not broadcast this transaction. Review the proposal again."
    message.contains("save sending state") && !unsettled ->
        "Nothing was sent. This device could not save the submission. Check available storage."
    pendingOutcome == PendingSendOutcome.Expired -> "The transaction expired without confirmation. Refresh before signing again."
    pendingOutcome == PendingSendOutcome.FailedOnChain -> "The transaction failed on-chain. A network fee may still apply."
    pendingOutcome == PendingSendOutcome.Unknown || unsettled ->
        "Confirmation is still unknown. Check both RPCs before attempting another transaction."
    message == SignRules.WALLET_DECLINED_MESSAGE -> "Your wallet declined the request. No vote or execution was sent."
    message.contains("different account") -> "Your wallet selected another account. Reconnect with the reviewed key."
    message.contains("withdrew its authorization") -> "Your wallet disconnected. Connect again to continue."
    message.contains("No installed wallet") -> "No installed wallet answered. Open a compatible wallet and try again."
    message.contains("timed out") -> "The wallet timed out. Check the proposal before trying again."
    message.contains("signature") -> "The wallet response did not match the verified transaction."
    else -> "The transaction could not be completed. Refresh the proposal to check its state."
}

@Composable
internal fun SignResult(
    outcome: SignResultOutcome,
    signer: SignerInfo?,
    close: () -> Unit,
    retry: () -> Unit,
    refreshSettlement: () -> Unit,
    checkExecution: (VerifiedProposalSnapshot) -> Unit,
) {
    when (outcome) {
        is SignResultOutcome.Failed -> {
            val other = outcome.isOtherMember(signer?.address)
            Heading(when {
                other -> "Another member submitted this transaction"
                outcome.receiptState == SubmissionNotice.State.NoReceipt -> "Wallet receipt missing"
                outcome.receiptState == SubmissionNotice.State.MemoryOnly -> "Receipt only in memory"
                outcome.unsettled -> "Check confirmation"
                outcome.pendingOutcome == PendingSendOutcome.FailedOnChain -> "Transaction failed"
                outcome.pendingOutcome == PendingSendOutcome.Expired -> "Transaction expired"
                outcome.message == SignRules.WALLET_DECLINED_MESSAGE -> "Wallet declined"
                else -> "Transaction interrupted"
            })
            Message(outcome.safeDetail())
            if (outcome.pendingSigner == null || outcome.pendingSigner == signer?.address) outcome.signature?.let { Receipt(it) }
            if (outcome.receiptState == SubmissionNotice.State.NoReceipt && outcome.retryable && !other) {
                OsButton("Check proposal status", retry, Modifier.testTag("check-wallet-dispatch"), wide = true, tone = ButtonTone.Primary)
            } else if (outcome.unsettled && outcome.signature != null && outcome.retryable) {
                OsButton("Check confirmation", retry, wide = true, tone = ButtonTone.Primary)
            }
        }
        is SignResultOutcome.Confirmed -> {
            Text(outcome.heading(), Modifier.testTag("sign-confirmed"), style = MaterialTheme.typography.headlineSmall)
            Note(outcome.detail())
            outcome.proposalAfter?.let { Note("${it.approvedCount} of ${it.threshold} approvals") }
            outcome.settlement?.let { SettlementProgress(it, refreshSettlement) }
            Receipt(outcome.signature)
            val candidate = outcome.executionCandidate
            if (candidate != null && signer != null && (outcome.unlockRemainingMs ?: 0) == 0L &&
                SignRules.blockFor(SignFlowAction.Execute, candidate, signer.address, System.currentTimeMillis()) == null
            ) {
                OsButton("Check execution", { checkExecution(candidate) }, Modifier.testTag("next-execution"),
                    tone = ButtonTone.Primary, wide = true)
            }
        }
    }
    ReturnToDetail(close)
}

@Composable
internal fun Receipt(signature: Sig) {
    val handler = LocalUriHandler.current
    var failed by remember(signature) { mutableStateOf(false) }
    HorizontalDivider()
    Note("Transaction signature")
    KeyText(signature.value, full = true)
    TextButton(onClick = {
        failed = runCatching { handler.openUri("https://explorer.solana.com/tx/${signature.value}") }.isFailure
    }) { Text("View on Explorer") }
    if (failed) Note("Couldn’t open Explorer. Copy the signature to check it in a browser.")
}

@Composable
private fun SettlementProgress(status: SettlementUiState, refresh: () -> Unit) {
    status.steps.forEach { step ->
        if (step.status != SettlementStepStatus.Todo && (step.id != "s11-step-keeper" || step.status == SettlementStepStatus.Active)) {
            val stop = step.status == SettlementStepStatus.Stop
            Text(step.label, Modifier.testTag(step.id), style = MaterialTheme.typography.titleMedium,
                color = if (stop) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
            step.detail?.let { Note(readableLabel(it, 180)) }
            step.trailing?.let { Note(it) }
        }
    }
    when (val result = status.settlement) {
        is SettlementFilled -> result.fillSig?.let { Receipt(it) }
        is SettlementRefunded -> result.refundSig?.let { Receipt(it) }
        is SettlementFailed -> Note("Check the venue and vault before making another request.")
        else -> OsButton("Refresh settlement", refresh, wide = true)
    }
}
