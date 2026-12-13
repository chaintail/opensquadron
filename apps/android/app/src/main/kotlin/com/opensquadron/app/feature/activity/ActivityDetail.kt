package com.opensquadron.app.feature.activity

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.members.PolicyField
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import java.time.Instant
import opensquadron.chaincore.model.Address

@Composable
internal fun ActivityDetailScreen(
    feed: ActivityFeed, display: DisplayLine, store: ActivityLabels, proposal: (ProposalTarget) -> Unit,
) {
    val row = display.row
    val entry = row.entry
    val detail = row.detail
    Box(Modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.TopCenter) {
        LazyColumn(
            Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxSize().navigationBarsPadding().testTag("s15-detail"),
            contentPadding = PaddingValues(OsSpacing.lg), verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            item { OsButton("All activity", feed::back, Modifier.testTag("s15-back"), small = true) }
            item {
                Panel {
                    Note(row.context)
                    Heading(row.title)
                    Note(localDateTime(row.at))
                    row.amount?.let {
                        Note(it.role)
                        Text(requireNotNull(row.token), style = MaterialTheme.typography.headlineSmall)
                        if (it.mint != "SOL") {
                            Note("Mint")
                            KeyText(it.mint, full = true)
                        }
                    }
                    val sequence = row.ordered
                    row.payments?.notes?.forEach { Note(it) }
                    if (sequence != null) {
                        Note("Read each amount separately. Execution confirms the proposal. Fills, fees and balance changes are unverified here.")
                    } else if (row.payments != null) {
                        row.payments.lines.forEachIndexed { i, line ->
                            val token = line.asset.mint.value != "SOL"
                            Text("${i + 1}. ${line.amount.value} ${line.asset.symbol}",
                                style = MaterialTheme.typography.titleMedium)
                            Note(if (token) "Destination token account" else "Destination address")
                            KeyText(line.to.value, full = true)
                            if (row.source == null) {
                                Note("Source")
                                KeyText(line.from.value, full = true)
                            }
                            if (token && row.amount == null) {
                                Note("Mint · ${line.asset.decimals} decimals")
                                KeyText(line.asset.mint.value, full = true)
                            }
                        }
                    } else if (row.actionCount > 1) Note("Showing the lead action of ${row.actionCount} decoded instructions.")
                    if (sequence == null && row.kind == EntryKind.Swap) Note("The input is recorded in the instruction. The fill price is unknown.")
                    if (row.keeper && sequence == null) Note("This action needs a keeper. Execution doesn’t confirm a fill.")
                    if (row.incomplete) Message("Some instructions couldn’t be decoded.")
                    row.proposal?.let {
                        OsButton("Open proposal", { proposal(it) }, Modifier.testTag("s15-proposal"),
                            tone = ButtonTone.Primary, wide = true)
                    }
                }
            }
            row.ordered?.let { sequence ->
                items(sequence.entries, key = { "action-${it.field("position")}" }) { OrderedActionCard(it) }
            }
            item { EditLabel(feed, display, store) }
            if (row.creator != null || row.recipient != null || row.source != null) item {
                Panel {
                    AddressLine("Source", row.source, display.sourceName)
                    val token = row.amount?.mint?.let { it != "SOL" } == true
                    AddressLine(if (token) "Destination token account" else "Recipient", row.recipient, display.recipientName)
                    AddressLine("Proposed by", row.creator, display.creatorName)
                    Note("Names come from this squadron’s local address book. Check the full address.")
                }
            }
            if (entry != null) {
                when {
                    row.key in feed.fetching -> item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                    detail == null -> item {
                        Panel {
                            Message(DETAIL_OFFLINE)
                            OsButton("Try again", { feed.retry(row.key) }, Modifier.testTag("s15-retry"), wide = true)
                        }
                    }
                    else -> {
                        item {
                            Panel {
                                Heading("Transaction")
                                Note("Fee · ${Fmt.rawToExact(detail.fee.toString(), 9)} SOL")
                                if (entry.failed) Message("Execution failed. Fees can still apply.")
                                if (detail.operations.isNotEmpty()) {
                                    Note("Squads instructions")
                                    for (operation in detail.operations) Text(operation)
                                }
                                Note("Net changes include fees and rent. They don’t identify the sender or recipient.")
                                if (!detail.tokenBalances) Note("Token balance records are unavailable.")
                            }
                        }
                        detail.config?.let { config ->
                            item {
                                Panel {
                                    Heading("${detail.version.label} · Signed transaction settings")
                                    Note("Priority fee · ${config.priorityFee ?: 0} lamports total")
                                    Note("Compute limit · ${config.computeUnitLimit ?: 0L} units")
                                    Note("Account data limit · ${config.loadedAccountsDataSizeLimit ?: 0L} bytes")
                                    Note("Heap · ${config.heapSize ?: 32_768L} bytes")
                                    Note("The total fee already includes any priority fee.")
                                }
                            }
                        }
                        val changes = detail.changes.filter { it.before != it.after }
                            .sortedByDescending { it.account == entry.address }
                        if (changes.isNotEmpty()) item { Heading("Balance changes") }
                        items(changes, key = { "${it.account}/${it.mint}" }) { movement ->
                            Panel {
                                val value = movement.net
                                Note(if (movement.account == entry.address) "Selected account" else "Other account")
                                Text((if (value.raw.signum() > 0) "+" else "") + value.display, style = MaterialTheme.typography.titleMedium)
                                KeyText(movement.account, full = true)
                                if (movement.mint != "SOL") {
                                    Note("Mint")
                                    KeyText(movement.mint, full = true)
                                }
                            }
                        }
                    }
                }
                item {
                    Panel {
                        Note("Listed account")
                        KeyText(entry.address, full = true)
                        Note("Transaction signature")
                        KeyText(entry.signature, full = true)
                        Note("Finalized slot · ${entry.slot}")
                    }
                }
            }
            if (row.at != null) item { Note("UTC · ${Instant.ofEpochMilli(row.at)}") }
        }
    }
}

@Composable
private fun AddressLine(title: String, address: Address?, name: String?) {
    if (address != null) {
        Note(if (name == null) title else "$title · $name")
        KeyText(address.value, full = true)
    }
}

@Composable
private fun EditLabel(feed: ActivityFeed, selected: DisplayLine, store: ActivityLabels) {
    var edit by remember { mutableStateOf<LabelEdit?>(null) }
    var text by remember { mutableStateOf("") }
    var issue by remember { mutableStateOf<String?>(null) }
    val original = edit
    Panel {
        Note("Private label")
        if (original == null) {
            selected.label?.let { Text(it, style = MaterialTheme.typography.titleMedium) }
            OsButton(if (selected.label == null) "Add label" else "Edit label", {
                issue = null
                val start = runCatching { store.edit(selected.row) }.getOrNull()
                if (start == null) issue = "Couldn’t open this label." else {
                    text = start.text
                    edit = start
                }
            }, Modifier.testTag("s15-edit"), wide = true)
        } else {
            PolicyField("Label", text, "s15-label", lines = 3) { if (it.length <= 80) text = it }
            Note("Saved on this phone. You can include it in a single export. Leave blank to remove it.")
            Actions {
                OsButton("Save", {
                    issue = store.save(selected.row, original, text, feed.current)
                    if (issue == null) edit = null
                }, Modifier.testTag("s15-save"), tone = ButtonTone.Primary)
                OsButton("Cancel", {
                    edit = null
                    issue = null
                }, Modifier.testTag("s15-cancel"))
            }
        }
        issue?.let { Message(it) }
    }
}
