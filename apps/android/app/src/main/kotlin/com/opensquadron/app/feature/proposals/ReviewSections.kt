@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import com.opensquadron.app.feature.sign.RenderedAction
import com.opensquadron.app.feature.sign.isRecordedSettings
import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import java.math.BigInteger
import java.net.URI
import java.util.Base64
import opensquadron.chaincore.model.*

@Composable
internal fun SimulationPanel(check: SimulationCheck?, keeper: Boolean) {
    Panel(Modifier.testTag("simulation")) {
        TagRow {
            when (check?.verdict) {
                SimulationCheckVerdict.V_confirmed -> Tag(if (keeper) TagId.RequestSimulated else TagId.SimulatedAsVault)
                SimulationCheckVerdict.V_contradicted -> Tag(TagId.Contradicted)
                else -> Tag(TagId.NotSimulated)
            }
            if (keeper) Tag(TagId.FillByKeeper)
        }
        Note(when {
            check?.verdict == SimulationCheckVerdict.V_contradicted ->
                "The simulation failed or disagreed with the decoded amounts. Review the warning before voting."
            check?.verdict == SimulationCheckVerdict.V_unconfirmed -> check.error ?: "Refresh the simulation before approving."
            check == null -> "Execution needs a separate on-chain simulation."
            keeper -> "This checks the request. A keeper determines the final fill."
            else -> "A preview of the vault instructions. Execution is checked separately."
        })
    }
}

@Composable
internal fun WarningPanel(flags: List<RiskFlag>, recordedSettings: Boolean = false) {
    Panel(Modifier.testTag("proposal-warnings")) {
        Heading("Review warnings")
        if (recordedSettings) Note("These checks use current permissions and limits.")
        flags.forEachIndexed { i, flag ->
            if (i > 0) HorizontalDivider()
            TagRow {
                ToneTag(if (flag.severity == Severity.V_danger) TagTone.Stop else TagTone.Review,
                    if (flag.severity == Severity.V_danger) "Warning" else "Review")
                if (flag.enforcement == RiskFlagEnforcement.V_onChain) Tag(TagId.OnChain)
                else ToneTag(TagTone.Muted, "Advisory")
            }
            val title = if (recordedSettings && flag.code == RiskCode.V_AGENT_CONFIG_PROPOSAL)
                "The proposer currently has Initiate permission only" else flag.code.explain()
            Text(title, style = MaterialTheme.typography.titleMedium)
            flag.evidence.forEach { (key, value) ->
                Note("${readableLabel(key, 48)} · ${readableLabel(value, 256)}")
            }
        }
    }
}

@Composable
internal fun ChangesPanel(diffs: List<SimulationCheckDiffsItem>) {
    Panel {
        Heading("What changes")
        diffs.forEachIndexed { i, diff ->
            if (i > 0) HorizontalDivider()
            val decimals = diff.asset.decimals.toInt()
            val before = diff.before.value.toBigInteger()
            val after = diff.after.value.toBigInteger()
            val delta = after - before
            fun exact(value: BigInteger) = Fmt.rawToExact(value.toString(), decimals)
            val signed = (if (delta.signum() < 0) "−" else "+") + exact(delta.abs()) + " " + diff.asset.unit()
            Text(signed, style = MaterialTheme.typography.titleMedium)
            KeyText(diff.account.value)
            Note("${exact(before)} → ${exact(after)} ${diff.asset.unit()}")
            val largest = maxOf(BigInteger.ONE, before, after)
            fun percent(n: BigInteger) = ((n * 100.toBigInteger()) / largest).toString()
            Gauge(value = percent(after), label = signed, before = percent(before),
                tone = if (delta.signum() < 0) GaugeTone.Review else GaugeTone.Pass)
        }
    }
}

@Composable
private fun AssetKey(asset: AssetRef) {
    if (asset.mint.value != "SOL") {
        Note("${asset.unit()} mint · ${asset.decimals} decimals")
        KeyText(asset.mint.value, full = true)
    }
}

@Composable
internal fun DecodedInstructions(actions: List<RenderedAction>) {
    if (actions.isEmpty()) Note("No decoded instructions.")
    actions.forEachIndexed { i, item ->
        if (i > 0) HorizontalDivider()
        if (item.action !is DecodedActionTransfer) {
            Text("${i + 1}. ${item.description.title}", style = MaterialTheme.typography.titleMedium)
            val fields = item.requested
            if (fields == null) item.description.lines.forEach { Note(it) }
            else fields.forEachIndexed { field, requested ->
                Note(requested.label, Modifier.testTag("settings-field-$i-$field"))
                requested.keys.forEachIndexed { key, address ->
                    KeyText(address.value, Modifier.testTag("settings-key-$i-$field-$key"), full = true)
                }
            }
        }
        when (val action = item.action) {
            is DecodedActionTransfer -> {
                val token = action.asset.mint.value != "SOL"
                Text("${i + 1}. Send ${action.amount.value} ${action.asset.unit()}",
                    Modifier.testTag("payment-amount-$i"), style = MaterialTheme.typography.titleMedium)
                Note(if (token) "Destination token account" else "Destination address")
                KeyText(action.to.value, Modifier.testTag("payment-to-$i"), full = true)
                Note(if (token) "Source token account" else "Source address")
                KeyText(action.from.value, full = true)
                AssetKey(action.asset)
            }
            is DecodedActionSwap -> {
                Text("Sell ${action.sellAmount.value} ${action.sell.unit()}")
                Text("Receive at least ${action.minBuyAmount.value} ${action.buy.unit()}")
                Note(action.route)
                AssetKey(action.sell)
                AssetKey(action.buy)
            }
            is DecodedActionUnknown -> {
                Message("This instruction is unknown. Check the raw data.")
                KeyText(action.programId.value, full = true)
            }
            else -> Unit
        }
    }
}

private val digits = "0123456789abcdef"
internal fun ByteArray.hexBytes() = buildString(size * 2) {
    for (b in this@hexBytes) {
        append(digits[(b.toInt() ushr 4) and 15])
        append(digits[b.toInt() and 15])
    }
}

@Composable
private fun DataHex(bytes: ByteArray) {
    val hex = remember(bytes) { bytes.hexBytes() }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Data · ${bytes.size} bytes", Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
        if (hex.isNotEmpty()) CopyButton(hex)
    }
    if (hex.isNotEmpty()) SelectionContainer {
        Text(hex, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
internal fun RawInstructions(review: ProposalReview) {
    Text("Proposal payload hash", style = MaterialTheme.typography.labelLarge)
    HashText(review.snapshot.payloadHashHex)
    if (review.instructions.isEmpty()) {
        Note("Stored ${review.proposal.kindLabel().lowercase()} actions")
        DataHex(review.snapshot.payload)
    }
    RawInstructions(review.instructions)
}

@Composable
internal fun RawInstructions(instructions: List<Ix>) {
    instructions.forEachIndexed { i, ix ->
        HorizontalDivider()
        Text("${i + 1}. Program", style = MaterialTheme.typography.titleMedium)
        KeyText(ix.programId.value, full = true)
        var expanded by remember(ix) { mutableStateOf(i == 0) }
        if (ix.keys.isNotEmpty()) TextButton(onClick = { expanded = !expanded }) {
            Text(if (expanded) "Hide accounts" else "Show ${ix.keys.size} accounts")
        }
        if (expanded) ix.keys.forEachIndexed { index, key ->
            val roles = listOfNotNull(if (key.isSigner) "signer" else null, if (key.isWritable) "writable" else "read only")
            Note("$index · ${roles.joinToString(" · ")}")
            KeyText(key.pubkey.value, full = true)
        }
        DataHex(remember(ix.dataB64) { Base64.getDecoder().decode(ix.dataB64) })
    }
}

@Composable
internal fun ApprovalPanel(review: ProposalReview, member: Address?) {
    val snapshot = review.snapshot
    val view = review.proposal
    val recorded = view.isRecordedSettings()
    val roster = if (recorded) emptyList() else snapshot.voters
    val voters = (roster + view.approved + view.rejected + view.cancelled).distinct()
    Panel {
        Heading("Approvals")
        if (view.status == ProposalStatus.V_active && view.isOpen()) {
            Text("${view.approved.size} of ${view.threshold} needed", style = MaterialTheme.typography.titleMedium)
            Note("${view.rejected.size} of ${view.rejectCutoff} rejection votes")
        } else {
            Note("${view.approved.size} approvals recorded")
        }
        if (view.isOpen() && snapshot.timeLockSec > 0L) Note("Execution waits ${snapshot.timeLockSec} seconds after approval.")
        if (view.status == ProposalStatus.V_approved) {
            Note("${snapshot.cancellationVotes} of ${view.threshold} cancellation votes from current members")
            if (view.cancelled.any { it !in snapshot.members }) Note("Votes from departed members drop out on the next vote to cancel.")
            if (view.cancelled.any { it in snapshot.members && it !in snapshot.voters }) Note("Members who lost voting permission keep earlier cancellation votes.")
        }
        voters.forEach { address ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    if (address == member) Text("You", color = MaterialTheme.colorScheme.primary)
                    KeyText(address.value, full = recorded || view.kind == ProposalViewKind.V_batch)
                    if (!recorded) {
                        if (address !in snapshot.members) Note("Former member")
                        else if (address !in snapshot.voters) Note("Former voter")
                    }
                }
                val state = when (address) {
                    in view.cancelled -> if (address in view.approved) "Approved, then voted to cancel" else "Voted to cancel"
                    in view.approved -> "Approved"
                    in view.rejected -> "Rejected"
                    member -> if (view.status == ProposalStatus.V_active && view.isOpen()) "Waiting on you" else "No vote"
                    else -> "No vote"
                }
                Note(state, Modifier.weight(1f))
            }
        }
    }
}

/** Host names only. A private RPC path or query can contain credentials. */
internal fun rpcHost(value: String): String = runCatching { URI(value).host }.getOrNull() ?: "RPC"

@Composable
internal fun ReadPanel(snapshot: VerifiedProposalSnapshot, verified: VerifiedRead = snapshot.proposal.read) {
    val view = snapshot.proposal
    val uri = LocalUriHandler.current
    var failure by remember { mutableStateOf(false) }
    Panel {
        Heading("Read from")
        if (view.hasPair()) CheckChip("Accounts match") else Message(DISAGREEMENT)
        verified.endpoints.forEach { Note(rpcHost(it)) }
        val slots = verified.accounts.map { it.slot }
        if (slots.isNotEmpty()) {
            Note(if (slots.min() == slots.max()) "Slot ${slots.min()}" else "Slots ${slots.min()}–${slots.max()}")
        }
        for ((label, key) in listOf("Proposal" to view.pdas.proposal, "Transaction" to view.pdas.transaction)) {
            Note("$label account")
            KeyText(key.value, full = true)
            TextButton(onClick = { failure = runCatching { uri.openUri("https://explorer.solana.com/address/${key.value}") }.isFailure }) {
                Text("$label on Explorer")
            }
        }
        if (failure) Note("No browser is available. Copy the account address to look it up.")
    }
}
