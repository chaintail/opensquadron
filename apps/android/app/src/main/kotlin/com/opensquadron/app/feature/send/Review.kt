package com.opensquadron.app.feature.send

import android.os.SystemClock
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import java.math.BigInteger
import kotlinx.coroutines.delay
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal

internal fun sol(lamports: BigInteger) = Fmt.rawToExact(lamports.toString(), 9) + " SOL"

private fun TransferProposal.amountLabel(raw: String = totalRaw, unit: TransferAsset = asset): String {
    val token = unit as? TransferAsset.Token
    val row = Holding(vaultIndex, token?.mint ?: "SOL", raw, token?.decimals ?: 9)
    return "${row.exact} ${row.name}"
}

private fun TransferProposal.lineLabel(index: Int) =
    if (additional?.repeatedRequest == null) "Recipient ${index + 1}" else "Payment ${index + 1}"

private fun TransferProposal.repeatedRecipient(index: Int): String? {
    val line = payments[index]
    val previous = payments.take(index)
    val same = previous.indices.firstOrNull {
        previous[it].recipient == line.recipient && previous[it].amountRaw == line.amountRaw && assets[it] == assets[index]
    } ?: -1
    if (same >= 0) return "Same amount and recipient as payment ${same + 1}."
    val owner = previous.indexOfFirst { it.recipient == line.recipient }
    return if (owner >= 0) "Same recipient as payment ${owner + 1}." else null
}

/** Group only the debits. Every recipient line below keeps the website's original position. */
@Composable
private fun MixedTotals(p: TransferProposal) {
    p.totals.entries.forEachIndexed { i, (unit, raw) ->
        val token = unit as? TransferAsset.Token
        if (i > 0) HorizontalDivider()
        Text(p.amountLabel(raw.toString(), unit), Modifier.testTag("s07-total-${i + 1}"),
            style = MaterialTheme.typography.titleLarge.copy(fontFeatureSettings = "tnum"))
        Note("Asset ${i + 1} · $raw raw units · ${token?.decimals ?: 9} decimals")
        if (token != null) {
            Note(if (token.program == CreateBuilder.TOKEN_2022_PROGRAM) "Token-2022 mint" else "Token mint")
            KeyText(token.mint, Modifier.testTag("s07-mint-${i + 1}"), full = true)
            Note("Vault token account")
            KeyText(p.sources.getValue(unit), Modifier.testTag("s07-source-${i + 1}"), full = true)
        }
    }
}

private fun TransferProposal.mixedCount() = "${payments.size} payments in ${totals.size} assets"

@Composable
internal fun Review(
    review: TransferReview,
    recipientName: String?,
    edit: () -> Unit,
    submit: () -> Unit,
    source: ImportedTransfer? = null,
    otherNames: Map<String, String> = emptyMap(),
    confirmedRepeat: ((String) -> Unit)? = null,
) {
    val state = review.state
    val draft = state.draft
    val p = state.proposal
    var elapsed by remember(review) { mutableStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(review) {
        while (review.current(elapsed)) {
            delay(1_000)
            elapsed = SystemClock.elapsedRealtime()
        }
    }
    val repeated = p.additional?.repeatedRequest
    val recipients = p.payments.distinctBy { it.recipient }.size
    var acknowledged by remember(review, source) { mutableStateOf(false) }
    fun activeRequest() = review.requestActive() && source?.matches(p) != false &&
        source?.lookups === draft.lookups &&
        (!p.mixed || (source != null && source.requestHash == p.additional?.mixedRequest)) &&
        (repeated == null || (source?.requestHash == repeated && confirmedRepeat != null))
    val active = review.current(elapsed) && activeRequest()
    val token = p.asset as? TransferAsset.Token
    val multi = p.payments.size > 1
    Heading("Review proposal #${p.index}")
    if (source != null) {
        Panel {
            Note("Requested by")
            Text(source.origin, style = MaterialTheme.typography.titleMedium)
            Note("Solana Mainnet · Vault ${p.vaultIndex}")
            Note("This site can request a proposal. The app shares its status, number and address only.")
            source.lookups?.let { tables ->
                Note("Both providers verified ${tables.positions.size} addresses from website lookup tables. " +
                    "The proposal stores those addresses directly.", Modifier.testTag("s07-lookup-summary"))
            }
        }
    }
    Panel(Modifier.testTag("s07-review")) {
        Note(when {
            p.mixed -> "${p.mixedCount()} · one proposal"
            repeated != null -> "Total for ${p.payments.size} payments · $recipients " + if (recipients == 1) "recipient" else "recipients"
            multi -> "Total for ${p.payments.size} recipients"
            else -> "Recipient gets on execution"
        })
        if (p.mixed) MixedTotals(p)
        else Text(p.amountLabel(), style = MaterialTheme.typography.headlineMedium.copy(fontFeatureSettings = "tnum"))
        if (!p.mixed && token != null) {
            Note(if (draft.holding.token2022) "Token-2022 mint" else "Token mint")
            KeyText(token.mint, full = true)
        }
        p.payments.forEachIndexed { i, line ->
            val name = if (i == 0) recipientName else otherNames[line.recipient]
            if (multi) {
                HorizontalDivider()
                Text("${i + 1}. ${p.amountLabel(line.amountRaw, p.assets[i])}", Modifier.testTag("s07-line-${i + 1}"),
                    style = MaterialTheme.typography.titleLarge)
            }
            p.repeatedRecipient(i)?.let { Message(it) }
            if (p.mixed) Note("Asset ${p.totals.keys.indexOf(p.assets[i]) + 1} · ${line.amountRaw} raw units")
            if (name != null) Text(name, style = MaterialTheme.typography.titleMedium)
            else ToneTag(TagTone.Review, "Unsaved recipient")
            val suffix = if (i == 0) "" else "-${i + 1}"
            KeyText(line.recipient, Modifier.testTag("s07-payee$suffix"), full = true)
            val offCurve = remember(line.recipient) { !Pda.isOnCurve(Base58.address(line.recipient)) }
            if (offCurve) Note("This is an off-curve address. Verify the intended vault or program.")
            if (p.assets[i] is TransferAsset.Token) {
                Note(if (line.createRecipientAccount) "New recipient token account" else "Recipient token account")
                KeyText(p.destinations[i], Modifier.testTag("s07-token$suffix"), full = true)
            }
        }
        p.memo?.let {
            Note("Public memo")
            Text(it)
        }
    }
    Panel {
        Heading(if (p.mixed) "Vault ${p.vaultIndex} · transfer authority" else "Vault ${p.vaultIndex}")
        KeyText(p.vault, full = true)
        Note("Balance after execution", Modifier.testTag("s07-preview-after"))
        val remaining = state.nativeBalance - (p.totals[TransferAsset.Sol] ?: BigInteger.ZERO) - review.cost.tokenRent
        if (p.mixed) {
            p.totals.entries.forEachIndexed { i, (unit, total) ->
                val after = if (unit == TransferAsset.Sol) remaining else state.balance(unit) - total
                Text("Asset ${i + 1} · ${p.amountLabel(after.toString(), unit)}",
                    Modifier.testTag("s07-after-${i + 1}"), style = MaterialTheme.typography.titleMedium)
            }
        } else Text("${draft.after} ${draft.holding.name}", style = MaterialTheme.typography.titleLarge)
        if (state.requiresAta) {
            val label = if (state.newAccounts == 1) "New token account rent" else "Rent for ${state.newAccounts} new accounts"
            Fee(label, review.cost.tokenRent, "s07-ata-rent")
            Note("Paid by the vault on execution. ${sol(remaining)} remains.")
        }
        ToneTag(TagTone.Pass, "Simulated as vault", Modifier.testTag("s07-sim-tag"))
        Note("Both providers checked slot ${state.accounts.slot} or later. Execution depends on future balances.")
    }
    Panel {
        Heading("Wallet cost now")
        Text(sol(review.cost.walletCost), style = MaterialTheme.typography.titleLarge)
        Fee("Network fee", review.cost.fee, "s07-preview-fee")
        Fee("Proposal rent", review.cost.proposalRent, "s07-preview-rent")
        Note("The proposal and transaction accounts hold rent until closed.")
        Note("Signing wallet · Solana mainnet")
        KeyText(p.creator, full = true)
    }
    var details by remember(review) { mutableStateOf(false) }
    TextButton(onClick = { details = !details }, modifier = Modifier.testTag("s07-details")) {
        Text(if (details) "Hide transaction details" else "Show transaction details")
    }
    if (details) {
        Panel {
            Note("Squadron")
            KeyText(p.multisig, full = true)
            Note("Proposal account")
            KeyText(p.proposalAddress, full = true)
            p.totals.keys.forEachIndexed { i, unit ->
                if (unit is TransferAsset.Token) {
                    if (!p.mixed) {
                        Note("Vault token account")
                        KeyText(p.source, full = true)
                    }
                    Note(if (p.mixed) "Asset ${i + 1} · Token program" else "Token program")
                    KeyText(unit.program, full = true)
                }
            }
            if (!p.mixed) {
                Text("Raw amount · ${p.totalRaw}")
                if (multi) p.payments.forEachIndexed { i, line -> Note("${p.lineLabel(i)} · ${line.amountRaw} units") }
            }
            Note("Vault message SHA-256")
            KeyText(p.intent().payloadHash, full = true)
            source?.let {
                Note("Imported request SHA-256")
                KeyText(it.requestHash, full = true)
                it.lookups?.let { tables ->
                    Heading("Website address tables")
                    Note("These are the original key positions and table indexes, starting at zero.")
                    tables.keys.forEachIndexed { i, key ->
                        Note("Table ${i + 1}")
                        KeyText(key, Modifier.testTag("s07-table-${i + 1}"), full = true)
                    }
                    tables.positions.forEach { entry ->
                        val tableNumber = tables.keys.indexOf(entry.table) + 1
                        val access = if (entry.writable) "writable" else "read only"
                        Note("Key ${entry.position} · $access · table $tableNumber · index ${entry.index}")
                        KeyText(entry.address, Modifier.testTag("s07-loaded-${entry.position}"), full = true)
                    }
                }
            }
            Note("Last valid block height · ${review.block.expires}")
        }
    }
    val votes = state.roster.threshold
    val voteText = if (votes == 1) "one approval" else "$votes approvals"
    val lock = state.roster.timeLock.takeIf { it > 0 }?.let { " and a $it-second time lock" }.orEmpty()
    Note("This creates a proposal. Execution requires $voteText$lock. You can vote separately.")
    if (active) {
        if (repeated != null) {
            Message("Repeated recipient. Execution will send every listed payment, including repeats.")
            Row(
                Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget).testTag("s07-repeat-ack")
                    .toggleable(acknowledged, role = Role.Checkbox) { acknowledged = it },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
            ) {
                Checkbox(checked = acknowledged, onCheckedChange = null)
                Text("I checked each repeated payment")
            }
        }
        HoldToConfirm(
            verb = HoldVerb.Propose,
            objectName = when {
                p.mixed -> p.mixedCount()
                repeated != null -> "${p.amountLabel()} in ${p.payments.size} payments to $recipients " +
                    if (recipients == 1) "recipient" else "recipients"
                multi -> "${p.amountLabel()} to ${p.payments.size} recipients"
                else -> "${p.amountLabel()} to ${p.recipient}"
            },
            enabled = repeated == null || acknowledged,
            onConfirm = {
                if (review.current(SystemClock.elapsedRealtime()) && activeRequest()) {
                    if (repeated == null) submit() else if (acknowledged) confirmedRepeat?.invoke(repeated)
                }
            },
            modifier = Modifier.fillMaxWidth().testTag("s07-create"),
        )
        Note("Review valid for ${((MAX_QUOTE_AGE_MS - (elapsed - review.reviewedAt)) + 999) / 1000} seconds.")
    } else {
        Message(if (!activeRequest()) "This site request is no longer active." else EXPIRED)
    }
    OsButton(if (source != null) "Close" else "Edit transfer", edit, Modifier.testTag("s07-edit"), wide = true)
}

@Composable
private fun Fee(label: String, amount: BigInteger, tag: String) {
    Row(Modifier.fillMaxWidth().testTag(tag), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Note(label, Modifier.weight(1f))
        Text(sol(amount), Modifier.weight(1f))
    }
}

@Composable
private fun Record(attempt: PendingTransfer, confirmedSignature: Boolean) {
    val p = attempt.proposal
    Panel {
        Note("Vault ${p.vaultIndex} · Solana mainnet")
        if (p.mixed) {
            Heading(p.mixedCount())
            KeyText(p.vault, full = true)
            MixedTotals(p)
        } else Text(p.amountLabel(), style = MaterialTheme.typography.titleLarge)
        p.payments.forEachIndexed { i, line ->
            Note(if (p.payments.size == 1) "Recipient" else "${p.lineLabel(i)} · ${p.amountLabel(line.amountRaw, p.assets[i])}")
            p.repeatedRecipient(i)?.let { Message(it) }
            KeyText(line.recipient, full = true)
            if (p.assets[i] is TransferAsset.Token) {
                Note("Destination token account")
                KeyText(p.destinations[i], full = true)
            }
        }
        if (!p.mixed) (p.asset as? TransferAsset.Token)?.let {
            Note("Mint")
            KeyText(it.mint, full = true)
        }
        Note("Proposed by")
        KeyText(p.creator, full = true)
        Note("Proposal account")
        KeyText(p.proposalAddress, full = true)
        attempt.signature?.let {
            Note(if (confirmedSignature) "Confirmed signature" else "Expected signature")
            KeyText(it.value, full = true)
        }
        Fee("Network fee", attempt.cost.fee, "s07-receipt-fee")
        Fee("Proposal rent", attempt.cost.proposalRent, "s07-receipt-rent")
        if (attempt.cost.tokenRent.signum() > 0) Fee("Estimated account rent on execution", attempt.cost.tokenRent,
            "s07-receipt-ata-rent")
    }
}

@Composable
internal fun Pending(attempt: PendingTransfer, retry: () -> Unit) {
    Heading("Checking proposal #${attempt.proposal.index}")
    Note("Confirmation is still uncertain. Check status before creating another proposal.")
    OsButton("Check status", retry, Modifier.testTag("s07-status"), wide = true, tone = ButtonTone.Pass)
    Record(attempt, false)
}

@Composable
internal fun Receipt(result: TransferResult.Created, nav: ShellNavigator, features: List<Feature>) {
    val attempt = result.attempt
    val p = attempt.proposal
    Heading(if (result.confirmedSignature) "Proposal #${p.index} created" else "Matching proposal #${p.index} found")
    Note("Verified at slot ${result.slot}. Check the proposal for votes and execution status.")
    val route = AppLinks.resolveRoute(AppLink.Proposal(Address(p.multisig), U64(p.index)), features)
    if (route != null) OsButton("View proposal", { nav.open(route) }, tone = ButtonTone.Pass, wide = true)
    OsButton("Done", { nav.back() }, wide = true)
    Record(attempt, result.confirmedSignature)
}
