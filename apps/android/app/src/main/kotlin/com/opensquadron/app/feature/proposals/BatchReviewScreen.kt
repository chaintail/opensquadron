@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.data.live.*
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.sign.RenderedAction
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import kotlinx.coroutines.CancellationException
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.wire.SquadsPda

private data class Window(val first: Long, val focus: Long? = null, val revision: Int = 0)

/** Deliberately has no connect, prepare, vote or wallet callbacks. */
@Composable
internal fun BatchReviewScreen(
    review: ProposalReview, member: Address?, selectedSquadron: Address?, now: Long,
    checking: Boolean, refresh: () -> Unit, load: BatchLoader?,
) {
    val binding = remember(review.snapshot) { review.batchBinding() }
    val view = binding.proposal
    val link = remember(view) { AppLink.Proposal(view.multisig, view.index) }
    var sharing by remember { mutableStateOf(false) }
    var request by remember { mutableStateOf(Window(1L)) }
    val requested = request
    // Changing pages, leaving the foreground or refreshing immediately discards the
    // previous page. A late completion only owns its old, detached state.
    var result by remember(binding, requested, checking) { mutableStateOf<BatchRead?>(null) }
    LaunchedEffect(binding, requested, checking) {
        if (checking) return@LaunchedEffect
        val reply = try {
            load?.invoke(binding, requested.first) ?: BatchRead.Problem(BatchProblem.Unavailable)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            BatchRead.Problem(BatchProblem.Unavailable)
        }
        result = if (reply is BatchRead.Page && !reply.belongsTo(binding, requested.first)) {
            BatchRead.Problem(BatchProblem.Changed)
        } else reply
    }
    val page = result as? BatchRead.Page
    val list = rememberLazyListState()
    val focus = LocalFocusManager.current
    val go: (Long, Boolean) -> Unit = { ordinal, exact ->
        focus.clearFocus()
        request = Window(batchFirst(ordinal), ordinal.takeIf { exact }, request.revision + 1)
    }
    LaunchedEffect(requested, page) {
        val offset = page?.items?.indexOfFirst { it.ordinal == requested.focus } ?: -1
        list.scrollToItem(if (offset < 0) 0 else 2 + offset)
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        LazyColumn(
            modifier = Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxWidth().testTag("review-scroll"),
            state = list,
            contentPadding = PaddingValues(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Batch #${view.index.value}", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    TextButton(onClick = { sharing = true }, modifier = Modifier.testTag("review-share")) { Text("Share") }
                    TextButton(onClick = refresh, enabled = result != null, modifier = Modifier.testTag("batch-refresh")) {
                        Text("Refresh")
                    }
                }
                Note("Squadron · Vault ${view.vaultIndex} · Read only on Android")
                KeyText(view.multisig.value, Modifier.testTag("review-squadron"), full = true)
                if (selectedSquadron != null && selectedSquadron != view.multisig) {
                    Note("This proposal belongs to a different squadron.", Modifier.testTag("review-other-squadron"))
                }
            }
            when (val state = result) {
                null -> item {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note(if (checking) "Checking the proposal and members…"
                        else "Checking the group starting at item ${requested.first}…", Modifier.testTag("batch-loading"))
                }
                is BatchRead.Problem -> item {
                    Panel {
                        Heading("Progress unavailable")
                        Message(state.explanation(), modifier = Modifier.testTag("batch-problem"))
                        if (requested.first > 1) OsButton("First items", { go(1L, false) })
                        if (state.reason in setOf(BatchProblem.MissingItem, BatchProblem.Lookup,
                                BatchProblem.InvalidItem, BatchProblem.TooLarge)) {
                            Note("You can check a different group by item number.")
                            FindBatchItem(MAX_BATCH_ITEM) { go(it, true) }
                        }
                    }
                }
                is BatchRead.Page -> {
                    item {
                        BatchProgress(state, review, now, go)
                    }
                    items(state.items, key = { it.ordinal }) { item ->
                        key(requested) {
                            BatchItemPanel(item, state, requested.focus == item.ordinal)
                        }
                    }
                    if (state.items.isNotEmpty()) item {
                        BatchNavigation(state, go)
                        if (state.first > 1L) TextButton(onClick = { go(1L, false) }) { Text("First items") }
                    }
                    item {
                        Panel {
                            Heading("Batch details")
                            Note("Proposed by")
                            KeyText(view.creator.value, full = true)
                            view.vaultIndex?.let { index ->
                                Note("Vault $index")
                                KeyText(remember(view) { SquadsPda.vault(view.multisig.value, index.toInt()).pubkey }, full = true)
                            }
                            Note("Current threshold · ${view.threshold} of ${review.snapshot.voters.size} voters")
                        }
                    }
                    item { ApprovalPanel(review, member) }
                    item { ReadPanel(review.snapshot, state.read) }
                }
            }
        }
        if (sharing) ProposalShare(link) { sharing = false }
    }
}

@Composable
private fun BatchProgress(page: BatchRead.Page, review: ProposalReview, now: Long, go: (Long, Boolean) -> Unit) {
    val view = page.binding.proposal
    val chainNow = review.snapshot.chainTimeAt(now)
    Panel(Modifier.testTag("batch-progress")) {
        TagRow {
            if (view.status == ProposalStatus.V_approved) ToneTag(TagTone.You, "Approved")
            ToneTag(TagTone.Muted, view.stateLabel(chainNow))
        }
        if (page.size == 0L) Heading("No items in this batch")
        else {
            Text("${page.executed} of ${page.size} executed", style = MaterialTheme.typography.headlineSmall)
            if (page.executed > 0L) {
                Note(if (page.executed == 1L) "Item 1 ran." else "Items 1–${page.executed} ran in order.")
            }
        }
        if (view.status == ProposalStatus.V_cancelled) {
            Note("Cancellation stopped the remaining items. Earlier executions still stand.")
        }
        if (view.status == ProposalStatus.V_approved) {
            if (view.stale) Message("Approved under earlier settings. This batch can still run under the current time lock.")
            if (review.snapshot.cancellationVotes > 0) {
                Message("${review.snapshot.cancellationVotes} of ${view.threshold} cancellation votes. A partial vote does not pause execution.")
            }
        }
        if (!view.stale && page.size > 0 && view.status in setOf(ProposalStatus.V_active, ProposalStatus.V_draft)) {
            Note("If approved, execution starts with item 1.")
        }
        page.nextInOrder?.let { next ->
            Note("Item $next is next in order. Execution requires a separate signature elsewhere.")
            TextButton(onClick = { go(next, true) }, modifier = Modifier.testTag("batch-outstanding")) {
                Text("View item $next")
            }
        }
        if (page.items.isNotEmpty()) {
            Note("Both RPCs matched items ${page.first}–${page.items.last().ordinal}. Refresh to check for changes.")
            Note("Amounts are from the stored instructions. They do not confirm a recipient’s balance or an actual swap fill.")
            if (page.size > 1L) FindBatchItem(page.size) { go(it, true) }
            BatchNavigation(page, go)
        }
    }
}

@Composable
private fun BatchNavigation(page: BatchRead.Page, go: (Long, Boolean) -> Unit) {
    val last = page.items.last().ordinal
    if (page.first == 1L && last == page.size) return
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        if (page.first > 1L) TextButton(onClick = { go(page.first - BATCH_WINDOW, false) }) { Text("Previous items") }
        if (last < page.size) TextButton(onClick = { go(last + 1, false) }) { Text("Next items") }
    }
}

@Composable
private fun FindBatchItem(size: Long, find: (Long) -> Unit) {
    var input by remember { mutableStateOf("") }
    val target = batchNumber(input, size)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
        OutlinedTextField(
            value = input, onValueChange = { input = it }, label = { Text("Item number") },
            singleLine = true, isError = input.isNotEmpty() && target == null,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            modifier = Modifier.weight(1f).testTag("batch-number"),
        )
        OsButton("Find", { target?.let(find) }, Modifier.testTag("batch-find"), enabled = target != null)
    }
    if (input.isNotEmpty() && target == null) Note("Enter a whole number from 1 to $size without leading zeros.")
}

@Composable
private fun BatchItemPanel(item: BatchItem, page: BatchRead.Page, focused: Boolean) {
    val ordinal = item.ordinal
    val actions = remember(item) {
        val renderer = WordingRenderer()
        item.actions.map { RenderedAction(it, renderer.describe(it)) }
    }
    var raw by remember(item) { mutableStateOf(false) }
    Panel(Modifier.testTag("batch-item-$ordinal")) {
        TagRow {
            ToneTag(if (focused) TagTone.You else TagTone.Ink, "Item $ordinal")
            ToneTag(if (ordinal <= page.executed) TagTone.Pass else TagTone.Muted, page.itemState(ordinal))
        }
        Note("Batch transaction account")
        KeyText(item.address.value, full = true)
        if (item.flags.isNotEmpty()) WarningPanel(item.flags)
        DecodedInstructions(actions)
        item.tableAddresses.forEachIndexed { index, key ->
            Note("Address table ${index + 1}")
            KeyText(key.value, full = true)
        }
        TextButton(onClick = { raw = !raw }, modifier = Modifier.testTag("batch-raw-$ordinal")) {
            Text(if (raw) "Hide raw instructions" else "Raw instructions · ${item.instructions.size}")
        }
        if (raw) {
            Note("Account data hash")
            HashText(page.read.accounts.first { it.address == item.address }.dataHash)
            RawInstructions(item.instructions)
        }
    }
}
