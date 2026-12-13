package com.opensquadron.app.feature.members

import android.os.SystemClock
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.send.EXPIRED
import com.opensquadron.app.feature.send.MAX_QUOTE_AGE_MS
import com.opensquadron.app.feature.send.sol
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import kotlinx.coroutines.delay
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.tx.create.ConfigProposal
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.SquadronCreation
import opensquadron.chaincore.tx.wire.SquadsPda

internal const val NO_COLLECTOR = "No collector. Account rent can’t be reclaimed."

internal fun MemberPermissions.mask() = (if (initiate) 1 else 0) or (if (vote) 2 else 0) or (if (execute) 4 else 0)

internal fun StoredConfigAction.title(): String = when (this) {
    is StoredConfigAction.AddMember -> "Add member"
    is StoredConfigAction.RemoveMember -> "Remove member"
    is StoredConfigAction.ChangeThreshold -> "Change threshold"
    is StoredConfigAction.SetTimeLock -> "Change time lock"
    is StoredConfigAction.SetRentCollector -> "Change rent collector"
    is StoredConfigAction.AddSpendingLimit -> "Grant spending access"
    is StoredConfigAction.RemoveSpendingLimit -> "Revoke spending access"
}

@Composable
internal fun LimitTerms(
    multisig: String,
    vault: Int,
    mint: String,
    raw: String,
    period: Int,
    spenders: List<String>,
    recipients: List<String>,
    precision: LimitPrecision?,
) {
    Text(precision?.format(raw) ?: "$raw base units", style = MaterialTheme.typography.titleLarge)
    Note("Vault $vault · ${periodLabel(period)} · $raw base units")
    KeyText(SquadsPda.vault(multisig, vault).pubkey, full = true)
    if (mint != NATIVE) {
        Note("Token mint")
        KeyText(mint, full = true)
        precision?.let { Note("${it.decimals} decimal places") }
    }
    Note("Can spend without a vote")
    spenders.forEach { KeyText(it, full = true) }
    if (recipients.isEmpty()) Message("Any recipient can be paid, without a vote or time lock.")
    else {
        Note("Allowed recipients")
        recipients.forEach { KeyText(it, full = true) }
    }
}

@Composable
private fun ProposedChanges(state: GovernanceState, order: ConfigProposal) {
    val snapshot = requireNotNull(state.plan.snapshot)
    val roster = snapshot.roster
    val request = requireNotNull(state.plan.change)
    Heading("Review proposal #${order.index}")
    for ((i, action) in order.actions.withIndex()) {
        Panel(Modifier.testTag("gov-action-$i")) {
            Heading(action.title())
            when (action) {
                is StoredConfigAction.AddMember -> {
                    KeyText(action.newMember.key, full = true)
                    Note("New permissions")
                    Text(roleText(action.newMember.permissions.mask))
                    if (action.newMember.canVote) Note("This key will count toward the voting threshold.")
                    if (action.newMember.canExecute) Note("This key will be able to execute approved proposals.")
                }
                is StoredConfigAction.RemoveMember -> {
                    KeyText(action.oldMember, full = true)
                    val old = roster.members.single { it.key == action.oldMember }
                    Note("Current permissions · ${roleText(old.permissions.mask)}")
                    Note(if (request.replacePermissions) "The next action restores this key with new permissions."
                        else "All member permissions will be removed.")
                    val referenced = snapshot.recent?.filter { it.awaitingExecution && action.oldMember in it.record.approved }
                    if (!referenced.isNullOrEmpty()) {
                        Message("This member voted on approved proposals that may still execute. Check " +
                            referenced.joinToString { "#${it.index}" } + ".")
                    }
                    val revoked = order.actions.count { it is StoredConfigAction.RemoveSpendingLimit }
                    if (revoked > 0) Message("This also removes $revoked spending " +
                        (if (revoked == 1) "limit" else "limits") + " for everyone sharing that access.")
                }
                is StoredConfigAction.ChangeThreshold -> {
                    Text("${roster.threshold} → ${action.newThreshold} of ${roster.voters} voters",
                        style = MaterialTheme.typography.titleLarge)
                    if (action.newThreshold == 1) Message("One voter will be able to approve a proposal alone.")
                    else if (action.newThreshold == roster.voters) Note("Every voter will be needed to approve.")
                }
                is StoredConfigAction.SetTimeLock -> {
                    Note("Current · ${durationLabel(roster.timeLock)}")
                    Text("New · ${durationLabel(action.newTimeLock)} (${action.newTimeLock} seconds)")
                    if (action.newTimeLock == 0L) Message("Approved proposals can execute immediately.")
                }
                is StoredConfigAction.SetRentCollector -> {
                    Note("Current collector")
                    roster.rentCollector?.let { KeyText(it, full = true) } ?: Note(NO_COLLECTOR)
                    Note("New collector")
                    action.newRentCollector?.let { KeyText(it, full = true) } ?: Message(NO_COLLECTOR)
                }
                is StoredConfigAction.AddSpendingLimit -> {
                    LimitTerms(order.multisig, action.vaultIndex, action.mint, action.amount, action.period,
                        action.members, action.destinations, request.precision)
                    Note("New spending limit account")
                    KeyText(GovernancePda.spendingLimit(order.multisig, action.createKey).pubkey, full = true)
                    Note("The cap is shared across these keys. They can spend up to it without a vote or time lock.")
                }
                is StoredConfigAction.RemoveSpendingLimit -> {
                    val current = snapshot.limits!!.entries.single { it.address == action.spendingLimit }.data
                    LimitTerms(order.multisig, current.vaultIndex, current.mint, current.amount, current.period,
                        current.members, current.destinations, if (current.mint == NATIVE) LimitPrecision.Sol else null)
                    Note("Access ends for all listed spenders when the proposal executes.")
                    KeyText(action.spendingLimit, full = true)
                }
            }
        }
    }
    val voters = roster.voters + order.actions.sumOf { action ->
        when (action) {
            is StoredConfigAction.AddMember -> if (action.newMember.canVote) 1L else 0L
            is StoredConfigAction.RemoveMember -> if (roster.members.single { it.key == action.oldMember }.canVote) -1L else 0L
            else -> 0L
        }
    }
    val threshold = order.actions.filterIsInstance<StoredConfigAction.ChangeThreshold>().singleOrNull()?.newThreshold
        ?: roster.threshold
    if (order.actions.any { it is StoredConfigAction.AddMember || it is StoredConfigAction.RemoveMember ||
            it is StoredConfigAction.ChangeThreshold || it is StoredConfigAction.SetTimeLock }) {
        Panel {
            Heading("After execution")
            Text("$threshold of $voters voters")
            val recent = snapshot.recent
            if (recent == null) Note("Recent approvals couldn’t be checked. Review proposal history first.")
            else {
                val scope = if (snapshot.partialHistory) "Last $PROPOSAL_WINDOW numbers" else "Proposal history"
                Note("$scope · ${recent.count { it.voting }} voting · ${recent.count { it.awaitingExecution }} awaiting execution")
            }
            Note("Earlier open proposals become stale. Approved vault transactions may still execute.")
        }
    }
    Note("Creating this proposal casts no vote. It needs ${roster.threshold} of ${roster.voters} voters to approve it.")
    Note("Execution can require additional account rent and fees.")
}

@Composable
private fun CreationDetails(tx: SquadronCreation) {
    Heading("Review your squadron")
    Panel {
        Text("${tx.threshold} of ${tx.members.count { it.vote }} voters", style = MaterialTheme.typography.headlineSmall)
        Note("Time lock · ${durationLabel(tx.timeLockSeconds)}")
        if (tx.threshold == 1) Message("One member can approve a proposal alone.")
        if (tx.timeLockSeconds == 0L) Message("Approval allows immediate execution.")
        Note("Members control changes. No separate authority can rewrite the rules.")
        Note("Squadron address")
        KeyText(tx.multisig, full = true)
        Note("Vault 0")
        KeyText(tx.vault, full = true)
        if (tx.rentCollector == null) Message(NO_COLLECTOR) else Note("Returned account rent goes to Vault 0.")
    }
    Heading("Membership")
    for (entry in tx.members) Panel {
        if (entry.key.value == tx.creator) ToneTag(TagTone.You, "You")
        KeyText(entry.key.value, full = true)
        Text(roleText(entry.mask()))
    }
}

@Composable
internal fun GovernanceReviewPage(review: GovernanceReview, edit: () -> Unit, submit: () -> Unit) {
    var time by remember(review) { mutableStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(review) {
        while (review.current(time)) {
            delay(1_000)
            time = SystemClock.elapsedRealtime()
        }
    }
    val order = review.state.order
    when (order) {
        is ConfigProposal -> ProposedChanges(review.state, order)
        is SquadronCreation -> CreationDetails(order)
    }
    Panel(Modifier.testTag("gov-wallet-cost")) {
        Note("Wallet cost now")
        Text(sol(review.cost.total), style = MaterialTheme.typography.headlineSmall)
        Note("Network fee · ${sol(review.cost.networkFee)}")
        Note("Account rent · ${sol(review.cost.rent)}")
        if (order is SquadronCreation) {
            Note("Creation fee · ${sol(review.cost.creationFee)}")
            KeyText(order.treasury, full = true)
        }
        ToneTag(TagTone.Pass, "Simulated on both providers")
        Note("Solana mainnet · Verified at slot ${review.state.accounts.slot}")
        Note("Signing wallet")
        KeyText(order.creator, full = true)
        Note("Balance after submission · ${sol(review.state.balance - review.cost.total)}")
    }
    var details by remember { mutableStateOf(false) }
    TextButton(onClick = { details = !details }) { Text(if (details) "Hide transaction details" else "Show transaction details") }
    if (details) Panel {
        if (order is ConfigProposal) {
            Note("Squadron")
            KeyText(order.multisig, full = true)
            Note("Proposal")
            KeyText(order.proposalAddress, full = true)
        } else if (order is SquadronCreation) {
            Note("Public creation key")
            KeyText(order.createKey, full = true)
        }
        Note("Last valid block height · ${review.block.expires}")
        Note("Review SHA-256")
        KeyText(order.intent().payloadHash, full = true)
    }
    if (review.current(time)) {
        val creating = order is SquadronCreation
        val description = if (creating) "squadron ${order.multisig}" else "settings change #${order.index} for ${order.multisig}"
        HoldToConfirm(if (creating) HoldVerb.Create else HoldVerb.Propose, description, submit,
            Modifier.fillMaxWidth().testTag("gov-hold"))
        Note("Review valid for ${((MAX_QUOTE_AGE_MS - (time - review.reviewedAt)) + 999) / 1000} seconds.")
    } else Message(EXPIRED)
    OsButton("Edit", edit, Modifier.testTag("gov-edit"), wide = true)
}
