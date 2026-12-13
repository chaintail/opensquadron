package com.opensquadron.app.feature.activity

import android.content.SharedPreferences
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.limits.vaultNumber
import com.opensquadron.app.feature.members.PolicyField
import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.send.parseRecipient
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.Address

@Composable
private fun rememberLabels(store: ActivityLabels): Map<String, String>? {
    var revision by remember(store) { mutableIntStateOf(0) }
    DisposableEffect(store) {
        val observer = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> revision++ }
        store.preferences.registerOnSharedPreferenceChangeListener(observer)
        onDispose { store.preferences.unregisterOnSharedPreferenceChangeListener(observer) }
    }
    return remember(store, revision) { runCatching { store.list() }.getOrNull() }
}

// Capture the selection itself in each button. A local function reference can compare
// equal to the previous one even after the rows or their permissions have changed.
private class ExportOptions(
    val available: Boolean,
    private val submit: ExportOptions.(LedgerFormat, Boolean) -> Unit,
) {
    var include by mutableStateOf(false)
    @Volatile var current = true

    fun save(format: LedgerFormat) {
        if (!current) return
        val named = available && include
        include = false
        submit(format, named)
    }
}

@Composable
internal fun ActivityBody(
    feed: ActivityFeed, member: Address?, contacts: List<Contact>, store: ActivityLabels, export: ActivityExport,
    change: (ActivityScope) -> Unit, proposal: (ProposalTarget) -> Unit,
) {
    val scope = feed.scope
    val window = feed.window
    val labels = rememberLabels(store)
    var filters by remember(feed) { mutableStateOf(ActivityFilters()) }
    var controls by remember(feed) { mutableStateOf(false) }
    var ledger by remember(feed) { mutableStateOf(false) }
    val list = rememberLazyListState()
    val display = remember(window.rows, contacts, labels, filters) {
        filters.apply(window.rows, contacts, labels.orEmpty())
    }
    val active = feed.selected?.let { selected -> window.rows.firstOrNull { it.key == selected } }
    val generation = feed.generation
    val filter = filters
    val options = remember(feed, generation, window, feed.loading, member, contacts, labels, store, filter, ledger, active, export) {
        val available = display.any {
            it.label != null || it.sourceName != null || it.recipientName != null || it.creatorName != null
        }
        ExportOptions(available) { format, named ->
            export.launch(LedgerExport(scope, display, format, window.coverage(), named,
                sameReport = {
                    current && ledger && feed.selected == null && !feed.loading &&
                        feed.generation == generation && feed.window === window && filters == filter
                },
                sameNames = {
                    export.sameContacts(contacts) && runCatching { store.list() }.getOrNull() == labels
                },
            ))
        }
    }
    DisposableEffect(options) {
        onDispose { options.current = false }
    }
    if (active != null) {
        val selected = ActivityFilters().apply(listOf(active), contacts, labels.orEmpty()).single()
        key(selected.row.key) { ActivityDetailScreen(feed, selected, store, proposal) }
        return
    }
    Box(Modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.TopCenter) {
        LazyColumn(
            Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxSize().navigationBarsPadding().testTag("s15-list"),
            state = list, contentPadding = PaddingValues(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            item("scope") {
                ActivityHeader(scope, member, change, feed.loading) {
                    export.finish(null)
                    feed.load()
                }
            }
            if (scope.tab == ActivityTab.Funds) item("funds") { FundsChoice(scope, change) }
            if (feed.loading) item("loading") {
                Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                    Note(if (feed.loaded) "Checking the next page…" else "Checking both providers…")
                    LinearProgressIndicator(Modifier.fillMaxWidth().testTag("s15-loading"))
                }
            }
            feed.issue?.let { issue ->
                item("issue") { Message(issue, modifier = Modifier.testTag("s15-issue")) }
            }
            if (feed.loaded) {
                item("coverage") { Coverage(window) }
                if (labels == null) item("labels") { Message("Local labels couldn’t be loaded.") }
                if (window.rows.isNotEmpty()) {
                    item("actions") {
                        Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                            Actions {
                                Choice("Filters", controls, "s15-filters") { controls = !controls }
                                Choice("Export", ledger, "s15-export") { ledger = !ledger }
                                if (filters != ActivityFilters()) {
                                    OsButton("Clear", { filters = ActivityFilters() }, Modifier.testTag("s15-clear"), small = true)
                                }
                            }
                            if (controls) ActivityFilterPanel(scope.tab, filters, window.rows) { filters = it }
                            if (ledger) ExportPanel(options, scope, display.size,
                                !feed.loading && display.isNotEmpty() && export.pending == null)
                            export.message?.let { Message(it, export.failed) }
                        }
                    }
                    item("count") {
                        Text("${display.size} of ${window.rows.size} loaded entries",
                            Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
                    }
                }
                if (display.isEmpty()) {
                    item("empty") { EmptyResult(window, filters != ActivityFilters()) { filters = ActivityFilters() } }
                } else {
                    items(display, key = { it.row.key }) { value ->
                        ActivityCard(value, value.row.key in feed.fetching) { feed.open(value.row.key) }
                    }
                }
                if (window.more) item("more") {
                    OsButton("Load more", { feed.load(more = true) }, Modifier.testTag("s15-more"),
                        wide = true, enabled = !feed.loading)
                }
            }
        }
    }
}

@Composable
private fun ActivityHeader(
    scope: ActivityScope, member: Address?, change: (ActivityScope) -> Unit, loading: Boolean, refresh: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            Column(Modifier.weight(1f)) {
                Text(Fmt.shortKey(scope.squadron.value), style = MaterialTheme.typography.titleMedium)
                Note(if (member == null) "Watching" else "Wallet connected")
            }
            OsButton("Refresh", refresh, Modifier.testTag("s15-refresh"), small = true, enabled = !loading)
        }
        Actions {
            for (tab in ActivityTab.entries) {
                Choice(tab.title, scope.tab == tab, "s15-tab-${tab.name}") {
                    if (tab != scope.tab) change(ActivityScope(scope.squadron, tab))
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun Actions(content: @Composable () -> Unit) {
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) { content() }
}

@Composable
private fun Choice(label: String, selected: Boolean, tag: String, click: () -> Unit) {
    FilterChip(
        selected = selected, onClick = click, label = { Text(label) },
        modifier = Modifier.heightIn(min = OsSpacing.touchTarget).testTag(tag),
    )
}

@Composable
private fun FundsChoice(scope: ActivityScope, change: (ActivityScope) -> Unit) {
    var editing by remember(scope) { mutableStateOf(false) }
    var index by remember(scope) { mutableStateOf(scope.vault.toString()) }
    var mint by remember(scope) { mutableStateOf(scope.mint) }
    val asset = when (scope.mint) {
        "SOL" -> "SOL"
        USD_COIN -> "USDC"
        else -> Fmt.shortKey(scope.mint)
    }
    Panel {
        Text("Vault ${scope.vault} · $asset", style = MaterialTheme.typography.titleMedium)
        Note(if (scope.mint == "SOL") "SOL account history" else "Associated token account history")
        if (!editing) {
            OsButton("Change account", { editing = true }, Modifier.testTag("s15-change"), wide = true)
        } else {
            PolicyField("Vault number", index, "s15-vault", numeric = true) { index = it.take(8) }
            val vault = vaultNumber(index)
            val valid = mint == "SOL" || (parseRecipient(mint)?.value == mint && mint != scope.squadron.value)
            if (vault == null) Note("Choose a vault from 0 to 255.")
            Actions {
                Choice("SOL", mint == "SOL", "s15-sol") { mint = "SOL" }
                Choice("USDC", mint == USD_COIN, "s15-usdc") { mint = USD_COIN }
                Choice("Other", mint !in listOf("SOL", USD_COIN), "s15-other") { mint = "" }
            }
            if (mint !in listOf("SOL", USD_COIN)) {
                PolicyField("Token mint", mint, "s15-mint", lines = 4) { if (it.length <= 128) mint = it }
                if (!valid) Note("Enter a token mint address.")
            }
            OsButton("Show history", {
                if (vault != null && valid) {
                    editing = false
                    change(scope.copy(vault = vault, mint = mint))
                }
            }, Modifier.testTag("s15-apply"), tone = ButtonTone.Primary, enabled = vault != null && valid, wide = true)
            OsButton("Cancel", { index = scope.vault.toString(); mint = scope.mint; editing = false }, wide = true)
        }
    }
}

@Composable
private fun ActivityFilterPanel(
    tab: ActivityTab, filters: ActivityFilters, rows: List<ActivityLine>, change: (ActivityFilters) -> Unit,
) {
    Panel {
        PolicyField("Search", filters.search, "s15-search") { change(filters.copy(search = it.take(180))) }
        if (tab == ActivityTab.Proposals) {
            Note("Action")
            Actions {
                Choice("All", filters.kind == null, "s15-kind-all") { change(filters.copy(kind = null)) }
                for (kind in EntryKind.entries.filter { it != EntryKind.Transaction }) {
                    Choice(kind.title, filters.kind == kind, "s15-kind-${kind.code}") { change(filters.copy(kind = kind)) }
                }
            }
            val vaults = rows.mapNotNull { it.vault }.distinct().sorted()
            if (vaults.isNotEmpty()) {
                Note("Vault")
                Actions {
                    Choice("All", filters.vault == null, "s15-vault-all") { change(filters.copy(vault = null)) }
                    for (vault in vaults) {
                        Choice("Vault $vault", filters.vault == vault, "s15-filter-$vault") { change(filters.copy(vault = vault)) }
                    }
                }
            }
        } else {
            Actions {
                Choice("All", filters.status == null, "s15-status-all") { change(filters.copy(status = null)) }
                for (status in listOf(EntryStatus.Finalized, EntryStatus.Failed)) {
                    Choice(status.title, filters.status == status, "s15-status-${status.name}") { change(filters.copy(status = status)) }
                }
            }
        }
    }
}

@Composable
private fun Coverage(window: ActivityWindow) {
    var expanded by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.xs)) {
        Note(window.coverage(), Modifier.testTag("s15-coverage"))
        if (window.partial) Message("The providers returned different lists. Only matching records are shown.")
        if (window.incomplete.isNotEmpty()) Message("Some records could not be verified and are omitted.")
        TextButton({ expanded = !expanded }, Modifier.testTag("s15-scope")) {
            Text(if (expanded) "Hide details" else "What’s included?")
        }
        if (expanded) Panel {
            if (window.scope.tab == ActivityTab.Proposals) {
                Note("Executed proposals are sorted by execution time. Older numbers may have executed later.")
                Note("Closed accounts may no longer appear. Amounts describe the lead action. Prices and fills aren’t inferred.")
                if (window.incomplete.isNotEmpty()) {
                    Note("Incomplete entries · " + window.incomplete.joinToString { "#${it.value}" })
                }
            } else {
                Note("Providers may have limited history. A finalized transaction can fail. Open one to check fees and changes.")
                Note("Only the first four entries are checked for details automatically.")
                window.address?.let { KeyText(it.key, full = true) }
                if (window.scope.mint != "SOL") {
                    Note("Mint")
                    KeyText(window.scope.mint, full = true)
                }
            }
            Note("Squadron")
            KeyText(window.scope.squadron.value, full = true)
        }
    }
}

@Composable
private fun EmptyResult(window: ActivityWindow, filtered: Boolean, clear: () -> Unit) {
    Panel(Modifier.testTag("s15-empty")) {
        Heading(when {
            filtered -> "No matches"
            window.scope.tab != ActivityTab.Proposals -> "No history returned"
            else -> "No executions found"
        })
        when {
            filtered -> OsButton("Clear filters", clear, wide = true)
            window.more -> Note("Check earlier proposal numbers to keep looking.")
            window.scope.tab != ActivityTab.Proposals -> Note("The providers may not retain older transactions.")
            window.absent > 0 || window.incomplete.isNotEmpty() -> Note("Unavailable records can leave gaps in this history.")
            else -> Note("Completed proposals will appear here.")
        }
    }
}

@Composable
private fun ActivityCard(value: DisplayLine, fetching: Boolean, open: () -> Unit) {
    val row = value.row
    Panel(Modifier.testTag("s15-row-${row.key}").clickable(role = Role.Button, onClickLabel = "View details", onClick = open)) {
        Note(row.context)
        Text(row.title, style = MaterialTheme.typography.titleMedium)
        row.ordered?.markets?.takeIf { it.isNotEmpty() }?.let { markets ->
            val label = markets.take(3).joinToString(" · ")
            Note(if (markets.size > 3) "$label · +${markets.size - 3} more" else label)
        }
        row.token?.let { text ->
            if (row.amount?.role in listOf("Swap input", "Collateral")) Note(requireNotNull(row.amount).role)
            Text(text, style = MaterialTheme.typography.titleLarge)
        }
        row.source?.let { Note("From ${value.party(value.sourceName, it)}") }
        row.recipient?.let { Note("To ${value.party(value.recipientName, it)}") }
        if (row.entry != null) Note(Fmt.shortKey(row.entry.signature))
        value.label?.let { Text(it, style = MaterialTheme.typography.bodyLarge) }
        if (row.keeper) Note(if (row.ordered == null) "Keeper fill unconfirmed" else "Keeper fills unconfirmed")
        if (row.incomplete) Note("Some actions couldn’t be decoded")
        if (fetching) Note("Checking details…") else if (row.detailUnavailable) Note("Details unavailable")
        Note(localDateTime(row.at))
    }
}

@Composable
private fun ExportPanel(
    options: ExportOptions, scope: ActivityScope, count: Int, ready: Boolean,
) {
    Panel {
        Heading("Save activity")
        val summary = if (count == 1) "One matching entry." else "$count matching entries, oldest first."
        Note("$summary Public keys and chain data stay in the file.")
        if (scope.tab != ActivityTab.Proposals) Note("Unchecked transaction details are left blank.")
        if (options.available) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget).testTag("s15-export-labels")
                    .toggleable(options.include, enabled = ready, role = Role.Checkbox) { options.include = it },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
            ) {
                Checkbox(checked = options.include, onCheckedChange = null, enabled = ready)
                Text("Include local labels")
            }
            Note(if (options.include) "This file will include private labels and contact names."
                else "Private labels and contact names are excluded.")
        }
        Actions {
            for (format in LedgerFormat.entries) {
                OsButton(format.name, { options.save(format) }, Modifier.testTag("s15-${format.extension}"), enabled = ready)
            }
        }
    }
}
