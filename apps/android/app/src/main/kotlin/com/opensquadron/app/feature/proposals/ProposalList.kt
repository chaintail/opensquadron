@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.sign.SubmissionNotice
import com.opensquadron.app.feature.sign.isRecordedSettings
import com.opensquadron.app.feature.sign.paymentReview
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.MemberKind
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.Severity

@Composable
internal fun ProposalList(
    queue: ProposalQueue,
    now: Long,
    refresh: () -> Unit,
    settings: () -> Unit,
    open: (ProposalTarget) -> Unit,
    earlier: () -> Unit = {},
    notices: List<SubmissionNotice> = emptyList(),
) {
    val tabs = QueueTab.entries.filter { queue.showMine || it != QueueTab.Mine }
    var requested by rememberSaveable(queue.multisig.value, queue.owner?.value) { mutableStateOf<QueueTab?>(null) }
    val tab = requested?.takeIf { it in tabs } ?: tabs.first()
    val groups = tabs.associateWith { queue.rows(it, now) }
    val rows = if (tab == QueueTab.History) {
        groups.getValue(tab).sortedWith(compareByDescending<ProposalView> { it.statusAt }.thenByDescending { it.index.value.toULong() })
    } else groups.getValue(tab)
    var vault by rememberSaveable(tab) { mutableStateOf<Long?>(null) }
    var kind by rememberSaveable(tab) { mutableStateOf<String?>(null) }
    val vaults = rows.mapNotNull { it.vaultIndex }.distinct().sorted()
    val kinds = rows.map { it.kindLabel() }.distinct().sorted()
    val filterVault = vault?.takeIf { it in vaults }
    val filterKind = kind?.takeIf { it in kinds }
    val filtered = rows.filter { (filterVault == null || filterVault == it.vaultIndex) && (filterKind == null || filterKind == it.kindLabel()) }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        LazyColumn(
            modifier = Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxSize().testTag("proposal-list"),
            contentPadding = PaddingValues(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            item(key = "title") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Proposals", Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall)
                    TextButton(onClick = refresh, enabled = !queue.refreshing) {
                        Text(when {
                            queue.refreshing -> "Updating…"
                            queue.range?.browsingEarlier == true || queue.failedEarlier -> "Refresh latest"
                            else -> "Refresh"
                        })
                    }
                }
                if (!queue.showMine && queue.roster != null) {
                    Note(if (queue.member == null) "Viewing only" else "This key can’t vote or execute.")
                }
            }
            itemsIndexed(notices, key = { _, notice -> "pending-${notice.index.value}" }) { _, notice ->
                SubmissionCard(notice) { open(ProposalTarget(queue.multisig, notice.index)) }
            }
            item(key = "tabs") {
                Segments(tabs.map {
                    val n = groups.getValue(it).size
                    if (queue.warning != null || queue.roster == null || (queue.partial && n == 0)) it.label
                    else "${it.label} $n"
                }, tabs.indexOf(tab)) { requested = tabs[it] }
            }
            if (queue.partial || queue.range?.browsingEarlier == true) item(key = "scope") {
                val range = queue.range
                Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                    range?.let { Note(it.scope, Modifier.testTag("proposal-scope")) }
                    if (queue.partial) {
                        Note("Counts and filters cover loaded proposals only. Other votes may still need you.",
                            Modifier.testTag("proposal-partial"))
                        if (range?.incomplete?.isNotEmpty() == true) {
                            val ids = range.incomplete.take(3).joinToString { "#${it.value}" }
                            val more = if (range.incomplete.size > 3) " and ${range.incomplete.size - 3} more" else ""
                            Note("Couldn’t verify $ids$more. Refresh to check again.")
                        }
                    }
                    if (range?.browsingEarlier == true) Note("Refresh latest restarts history at the newest proposal.")
                }
            }
            if (queue.warning != null) item {
                Message(queue.warning, modifier = Modifier.testTag("queue-problem"))
                if (queue.proposals.isNotEmpty()) Note("Showing the last read for this squadron. Opening a proposal checks it again.")
                TextButton(onClick = settings) { Text("Check RPC settings") }
            }
            if (tab != QueueTab.Mine && (vaults.size > 1 || kinds.size > 1)) item {
                TagRow {
                    if (vaults.size > 1) FilterMenu("All vaults", vaults, filterVault, { "Vault $it" }) { vault = it }
                    if (kinds.size > 1) FilterMenu("All kinds", kinds, filterKind, { it }) { kind = it }
                }
            }
            if (filtered.isEmpty() && queue.warning == null) {
                item {
                    if (queue.refreshing) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                        Note("Reading votes and proposal details…")
                    } else Panel {
                        Heading(when {
                            queue.partial -> "No matches in the loaded proposals"
                            rows.isNotEmpty() -> "No matching proposals"
                            tab == QueueTab.Mine -> "Nothing needs you"
                            tab == QueueTab.Active -> "No open proposals"
                            else -> "No history yet"
                        })
                        when {
                            rows.isNotEmpty() -> OsButton("Clear filters", { vault = null; kind = null })
                            tab == QueueTab.Mine -> {
                                Note("Votes and unlocked proposals for your key appear here.")
                                OsButton("Active proposals", { requested = QueueTab.Active })
                            }
                            tab == QueueTab.Active -> Note("Proposals stay here until they close.")
                            else -> Note("Completed and stale proposals appear here.")
                        }
                    }
                }
            }
            itemsIndexed(filtered, key = { _, row -> row.index.value }) { i, row ->
                if (tab == QueueTab.History && row.day(now) != filtered.getOrNull(i - 1)?.day(now)) {
                    Text(row.day(now), Modifier.padding(vertical = OsSpacing.sm), style = MaterialTheme.typography.titleMedium)
                }
                ProposalCard(
                    view = row,
                    now = now,
                    agent = queue.roster?.any { it.key == row.creator && it.kind == MemberKind.V_agent } == true,
                    request = if (queue.warning == null) row.requestLabel(queue.member, now, queue.roster) else null,
                    open = { open(ProposalTarget(row.multisig, row.index)) },
                )
            }
            if (queue.canLoadEarlier) item(key = "earlier") {
                Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                    if (queue.failedEarlier) Note("Couldn’t load earlier proposals. Your previous results are still here.")
                    OsButton(
                        when {
                            queue.refreshing -> "Checking…"
                            queue.failedEarlier -> "Retry earlier proposals"
                            else -> "Load earlier proposals"
                        },
                        earlier, Modifier.testTag("proposal-earlier"), wide = true, enabled = !queue.refreshing,
                    )
                }
            }
        }
    }
}

@Composable
internal fun Segments(labels: List<String>, current: Int, onSelect: (Int) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val large = LocalDensity.current.fontScale > 1.35f
    Surface(color = scheme.surfaceContainerHigh, shape = MaterialTheme.shapes.extraLarge) {
        @Composable
        fun tab(index: Int, modifier: Modifier) {
            val selected = index == current
            Surface(
                shape = MaterialTheme.shapes.extraLarge,
                color = if (selected) scheme.primary else scheme.surfaceContainerHigh,
                contentColor = if (selected) scheme.onPrimary else scheme.onSurfaceVariant,
                modifier = modifier.heightIn(min = OsSpacing.touchTarget)
                    .selectable(selected, role = Role.Tab, onClick = { onSelect(index) }),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Text(labels[index], Modifier.padding(horizontal = OsSpacing.xs), style = MaterialTheme.typography.labelLarge)
                }
            }
        }
        val strip = Modifier.selectableGroup().fillMaxWidth().padding(OsSpacing.xs)
        if (large) Column(strip) {
            labels.indices.forEach { tab(it, Modifier.fillMaxWidth()) }
        } else Row(strip) {
            labels.indices.forEach { tab(it, Modifier.weight(1f)) }
        }
    }
}

@Composable
private fun <T> FilterMenu(all: String, options: List<T>, selected: T?, label: (T) -> String, choose: (T?) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        OsButton(selected?.let(label) ?: all, { expanded = true }, small = true, glyph = Glyph.Down)
        DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
            DropdownMenuItem(text = { Text(all) }, onClick = { expanded = false; choose(null) })
            options.forEach { value ->
                DropdownMenuItem(text = { Text(label(value)) }, onClick = { expanded = false; choose(value) })
            }
        }
    }
}

@Composable
private fun SubmissionCard(notice: SubmissionNotice, open: () -> Unit) {
    val status = when (notice.state) {
        SubmissionNotice.State.NoReceipt -> "The wallet may have sent this vote. No receipt arrived."
        SubmissionNotice.State.MemoryOnly -> "The receipt is only in memory. Copy the signature before closing the app."
        SubmissionNotice.State.Receipt -> "A receipt on this device still needs confirmation."
        SubmissionNotice.State.OtherExecution -> "Another member’s execution needs confirmation."
        SubmissionNotice.State.Unreadable -> "This device couldn’t read the full request."
    }
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = MaterialTheme.shapes.extraLarge) {
        Column(Modifier.fillMaxWidth().padding(OsSpacing.md), verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            Text("Check wallet status · ${notice.action.placard}", style = MaterialTheme.typography.titleMedium)
            Note(status)
            OsButton("Review proposal #${notice.index.value}", open,
                Modifier.testTag("pending-proposal-${notice.index.value}"), wide = true)
        }
    }
}

@Composable
private fun ProposalCard(view: ProposalView, now: Long, agent: Boolean, request: String?, open: () -> Unit) {
    val batch = view.kind == ProposalViewKind.V_batch
    val heading = remember(view) { if (batch) "Review batch progress" else SignRules.summaryOf(view.actions) }
    val amount = remember(view) { if (batch) null else SignRules.amountOf(view.actions) }
    val payments = remember(view) { if (batch) null else paymentReview(view.actions) }
    val scheme = MaterialTheme.colorScheme
    val warning = if (batch && view.hasPair()) null else view.warningLabel()
    val danger = view.flags.any { it.severity == Severity.V_danger } || SignRules.hasIncompleteDecode(view)
    Surface(
        shape = MaterialTheme.shapes.extraLarge,
        color = scheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth().testTag("proposal-${view.index.value}")
            .clickable(role = Role.Button, onClickLabel = "Review proposal ${view.index.value}", onClick = open),
    ) {
        Column(Modifier.padding(OsSpacing.lg), verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                Text("#${view.index.value}", Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelLarge, color = scheme.primary)
                Note(view.kindLabel() + (view.vaultIndex?.let { " · Vault $it" } ?: ""), Modifier.weight(2f))
                Note(view.age(now))
            }
            Text(heading, style = MaterialTheme.typography.titleMedium)
            if (amount != null) {
                val detail = if (payments?.heading != null) "$amount total" else amount
                Text(detail, style = MaterialTheme.typography.titleLarge, color = scheme.primary)
            }
            if (payments?.needsCare == true) Note(payments.notes.first())
            TagRow {
                ToneTag(if (view.status == ProposalStatus.V_executed) TagTone.Pass else TagTone.Muted, view.stateLabel(now))
                request?.let { ToneTag(TagTone.You, it) }
                if (agent && view.isRecordedSettings()) ToneTag(TagTone.Muted, "Current agent")
                else if (agent) Tag(TagId.Agent)
                if (warning != null) ToneTag(if (danger) TagTone.Stop else TagTone.Review, warning)
                if (view.rejected.isNotEmpty() && view.status == ProposalStatus.V_active) ToneTag(TagTone.Review, "${view.rejected.size} rejected")
            }
            if (batch) Note("Read only on Android. Open to check each item.")
            if (view.status == ProposalStatus.V_approved) {
                when {
                    !view.isOpen() -> Note("These settings can no longer run. Voters can still cancel.")
                    view.stale -> Note("Approved under earlier settings. This can still execute under the current time lock.")
                }
                if (view.isOpen() && view.cancelled.isNotEmpty()) Note("A vote to cancel does not pause execution.")
            }
        }
    }
}
