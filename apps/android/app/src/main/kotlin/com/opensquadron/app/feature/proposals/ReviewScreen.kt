@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.data.live.VerifiedChainReader
import com.opensquadron.app.feature.agents.*
import com.opensquadron.app.feature.intel.*
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.sign.*
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.detailPanels
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runInterruptible
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.SolanaRpc

/** Mounted by the pushed screen. The target is the parsed link, even when another squadron
 * is selected in the tab bar. A new session or target starts with no cached detail or action.
 */
@Composable
internal fun ReviewScreen(
    target: ProposalTarget,
    session: SquadronSession,
    nav: ShellNavigator,
    sheetOpen: Boolean,
    revision: Int,
    checkPending: (() -> Unit)? = null,
    sign: (ProposalReview, SignFlowAction) -> Unit,
) {
    key(session, target, revision) {
        val pair = session.endpoints
        val gateway = remember { LiveSignChainGateway(pair.primary, pair.secondary) }
        val rpc = remember { SolanaRpc(pair.primary, pair.secondary) }
        val visible = foreground()
        var result by remember { mutableStateOf<DetailRead?>(null) }
        var checking by remember { mutableStateOf(true) }
        var request by remember { mutableIntStateOf(0) }
        LaunchedEffect(visible, sheetOpen, request) {
            if (sheetOpen || !visible) {
                if ((result as? DetailRead.Ready)?.review?.proposal?.kind == ProposalViewKind.V_batch) checking = true
                return@LaunchedEffect
            }
            while (true) {
                checking = true
                val read = loadReview(target, pair, gateway) { snapshot, instructions ->
                    simulateVault(rpc, snapshot, instructions, session.member)
                }
                result = read
                checking = false
                if (read !is DetailRead.Ready || !read.review.proposal.isOpen() ||
                    read.review.proposal.kind == ProposalViewKind.V_batch) break
                delay(45_000)
            }
        }
        val refresh: () -> Unit = {
            checking = true
            request++
        }
        when (val state = result) {
            null -> Page {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("Reading both RPCs and decoding the proposal…")
                checkPending?.let { PendingCheck(it) }
            }
            is DetailRead.Problem -> Page {
                Heading("Can’t open proposal #${target.index.value}")
                Note("Squadron")
                KeyText(target.multisig.value, full = true)
                Message(state.message, modifier = Modifier.testTag("proposal-problem"))
                checkPending?.let { PendingCheck(it) }
                OsButton("Try again", refresh, tone = ButtonTone.Primary, wide = true, enabled = !checking)
                OsButton("RPC settings", { nav.open("settings") }, wide = true)
            }
            is DetailRead.Ready -> {
                val review = state.review
                val view = review.proposal
                val intel = rememberIntel(session, view, visible && !sheetOpen && view.kind != ProposalViewKind.V_batch)
                val batchReader = remember(rpc) { VerifiedChainReader(rpc, maxVerifiedAccountsPerBatch = 10) }
                val desk = if (session.active == view.multisig && view.kind == ProposalViewKind.V_vault &&
                    view.creator !in review.snapshot.voters && view.creator !in review.snapshot.executors) {
                    rememberAgentDesk(session, nav, ProposalFocus(view.index, view.creator, review.snapshot.payloadHashHex))
                } else null
                val now = displayClock(visible)
                ReviewContent(
                    review = review,
                    member = session.member,
                    now = now,
                    checking = checking || !visible || sheetOpen,
                    refresh = refresh,
                    connect = { nav.open("connect") },
                    sign = { action ->
                        val item = review.copy(checks = intel.checks, readWarning = intel.acknowledged)
                        if (!checking && visible && !sheetOpen && item.allows(action, System.currentTimeMillis())) {
                            sign(item, action)
                        }
                    },
                    intel = intel,
                    agent = desk,
                    selectedSquadron = session.active,
                    checkPending = checkPending,
                    loadBatch = { binding, first ->
                        runInterruptible(Dispatchers.IO) { batchReader.loadBatchPage(binding, first) }
                    },
                )
            }
        }
    }
}

@Composable
internal fun ReviewContent(
    review: ProposalReview,
    member: Address?,
    now: Long,
    checking: Boolean,
    refresh: () -> Unit,
    connect: () -> Unit,
    sign: (SignFlowAction) -> Unit,
    intel: IntelController? = null,
    agent: AgentDesk? = null,
    selectedSquadron: Address? = null,
    checkPending: (() -> Unit)? = null,
    loadBatch: BatchLoader? = null,
) {
    if (review.proposal.kind == ProposalViewKind.V_batch) {
        key(review.snapshot, member, selectedSquadron) {
            BatchReviewScreen(review, member, selectedSquadron, now, checking, refresh, loadBatch)
        }
        return
    }
    val snapshot = review.snapshot
    val view = review.proposal
    val display = remember(review) { SignRules.toSummary(snapshot, projection = review.projection) }
    val recorded = view.isRecordedSettings()
    val payments = remember(view) { paymentReview(view.actions) }
    val chainNow = snapshot.chainTimeAt(now)
    val unlock = view.statusAt + snapshot.timeLockSec * 1_000L
    var raw by rememberSaveable(view.multisig.value, view.index.value) { mutableStateOf(false) }
    val findings = intel?.checks?.rows
    val input = remember(review, findings) { DetailPanelInput(review.projection, findings) }
    val panels = remember { detailPanels<DetailPanelInput>() }
    val link = remember(review.target) { AppLink.Proposal(view.multisig, view.index) }
    var sharing by remember(link, member) { mutableStateOf(false) }

    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        LazyColumn(
            modifier = Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxWidth().weight(1f).testTag("review-scroll"),
            contentPadding = PaddingValues(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Note("Squadron", Modifier.weight(1f))
                    TextButton(onClick = { sharing = true }, modifier = Modifier.testTag("review-share")) {
                        Text("Share")
                    }
                    TextButton(onClick = refresh, enabled = !checking) { Text("Refresh") }
                }
                KeyText(view.multisig.value, Modifier.testTag("review-squadron"), full = true)
                if (selectedSquadron != null && selectedSquadron != view.multisig) {
                    Note("This proposal belongs to a different squadron.", Modifier.testTag("review-other-squadron"))
                }
                if (checking) LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            item {
                Panel {
                    TagRow {
                        ToneTag(TagTone.Ink, view.kindLabel())
                        view.vaultIndex?.let { ToneTag(TagTone.Muted, "Vault $it") }
                        ToneTag(TagTone.You, view.stateLabel(chainNow, unlock))
                    }
                    Text(display.summaryTitle, style = MaterialTheme.typography.headlineSmall)
                    if (recorded && view.status != ProposalStatus.V_approved) {
                        Note(when (view.status) {
                            ProposalStatus.V_executed -> "Executed. The settings may have changed since then."
                            ProposalStatus.V_cancelled -> "Cancelled. This proposal didn’t change any settings."
                            ProposalStatus.V_rejected -> "Rejected. This proposal didn’t change any settings."
                            else -> "Newer settings made this request inactive. It can no longer run."
                        }, Modifier.testTag("settings-status"))
                    }
                    display.amountDisplay?.let {
                        if (payments?.heading != null) Note("Transfer total")
                        Text(it, style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.primary)
                    }
                    payments?.notes?.forEach { Note(it) }
                    if (view.status == ProposalStatus.V_approved) {
                        when {
                            !view.isOpen() -> {
                                Note("A settings change prevents this proposal from running. Current voters can still cancel.")
                                if (snapshot.cancellationVotes > 0) {
                                    Note("${snapshot.cancellationVotes} of ${view.threshold} cancellation votes.")
                                }
                            }
                            view.stale -> Message("Approved under earlier settings. This can still execute under the current time lock.")
                        }
                        if (view.isOpen()) {
                            if (snapshot.cancellationVotes > 0) {
                                Message("${snapshot.cancellationVotes} of ${view.threshold} cancellation votes. Execution remains possible until cancellation is confirmed.")
                            }
                            Note(when {
                                chainNow < unlock -> "Execution needs a separate signature after the time lock ends."
                                else -> "The time lock has ended. Execution still needs checks and a separate signature."
                            })
                        }
                    }
                    Note("Status updated ${Fmt.clock(view.statusAt, chainNow)}")
                    Note(if (view.creator == member) "Proposed by you" else "Proposed by")
                    KeyText(view.creator.value, full = recorded)
                    if (!recorded) TagRow {
                        if (view.creator in snapshot.voters) ToneTag(TagTone.Muted, "Vote")
                        if (view.creator in snapshot.executors) ToneTag(TagTone.Muted, "Execute")
                    }
                    view.memo?.let { memo ->
                        HorizontalDivider()
                        Note("Proposer’s note")
                        Text(readableLabel(memo, 512))
                    }
                }
            }
            if (view.kind == ProposalViewKind.V_vault && (view.isOpen() || review.simulation != null)) {
                item { SimulationPanel(review.simulation, display.settlesByKeeper) }
            }
            if (view.flags.isNotEmpty()) item { WarningPanel(view.flags, recordedSettings = recorded) }
            review.simulation?.diffs?.takeIf { it.isNotEmpty() }?.let { diffs -> item { ChangesPanel(diffs) } }
            // A generated registration adds a panel without requiring an edit to this host.
            items(panels.size) { i ->
                CompositionLocalProvider(
                    LocalIntel provides intel?.let { IntelPresentation(it, now) },
                    LocalAgentDesk provides agent,
                ) { panels[i].Content(input) }
            }
            item {
                Panel {
                    Heading("Instructions")
                    Segments(listOf("Decoded", "Raw"), if (raw) 1 else 0) { raw = it == 1 }
                    when {
                        raw -> RawInstructions(review)
                        recorded && display.actions.isEmpty() ->
                            Message("The original settings couldn’t be verified. Refresh or inspect the raw data.")
                        else -> DecodedInstructions(display.actions)
                    }
                }
            }
            item { ApprovalPanel(review, member) }
            item { ReadPanel(snapshot) }
        }
        if (agent != null) AgentSheet(agent, now, connect)
        if (checkPending != null) PendingCheck(checkPending)
        else DecisionDock(review, member, now, checking, connect, sign, intel)
        if (sharing) ProposalShare(link) { sharing = false }
    }
}

@Composable
private fun PendingCheck(check: () -> Unit) {
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Column(
            Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxWidth().navigationBarsPadding().padding(OsSpacing.md),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        ) {
            Note("This device has an unresolved wallet request. Checking won’t request a signature or resend it.")
            OsButton("Check submission", check, Modifier.testTag("review-check-pending"), wide = true)
        }
    }
}

@Composable
private fun DecisionDock(
    review: ProposalReview, member: Address?, now: Long, checking: Boolean,
    connect: () -> Unit, sign: (SignFlowAction) -> Unit, intel: IntelController?,
) {
    val view = review.proposal
    val snapshot = review.snapshot
    val choices = review.choices(member, now)
    val chainNow = snapshot.chainTimeAt(now)
    val unlock = view.statusAt + snapshot.timeLockSec * 1_000L
    val reason = when {
        checking -> "Checking the proposal…"
        !view.isOpen() && view.status == ProposalStatus.V_approved -> "This settings proposal can no longer run."
        !view.isOpen() -> view.stateLabel(chainNow)
        view.kind == ProposalViewKind.V_batch -> "Batch proposals can’t be signed here."
        member == null -> "Connect a wallet to vote or execute."
        member !in snapshot.voters && member !in snapshot.executors -> "This key can’t vote or execute."
        view.status == ProposalStatus.V_draft -> "Voting hasn’t opened."
        SignRules.hasIncompleteDecode(view) -> "Incomplete decode. Approval and execution are blocked."
        member in view.cancelled -> "You voted to cancel. Execution can still go through."
        view.status == ProposalStatus.V_approved && unlock > chainNow -> view.stateLabel(chainNow, unlock)
        view.status == ProposalStatus.V_approved && member !in snapshot.executors -> "Only an executor can run this proposal."
        review.simulation?.verdict == SimulationCheckVerdict.V_contradicted || review.simulation?.error != null ->
            "The simulation conflicts with this proposal. Approval and execution are blocked."
        review.simulation?.verdict == SimulationCheckVerdict.V_unconfirmed -> "Refresh the simulation before approving."
        member in view.approved && view.status == ProposalStatus.V_active -> "You approved. Rejecting replaces your vote."
        member in view.rejected && view.status == ProposalStatus.V_active -> "You voted against this. Approving replaces your vote."
        choices.isEmpty() -> "No action available for this key."
        else -> null
    }
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Column(
            Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxWidth().navigationBarsPadding().padding(OsSpacing.md),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        ) {
            if (intel != null) ChecksDock(intel, view, now)
            if (reason != null) Note(reason)
            if (member == null && (view.isOpen() || view.status == ProposalStatus.V_approved)) {
                OsButton("Connect wallet", connect, wide = true, enabled = !checking)
            } else if (choices.isNotEmpty() && member != null) {
                @Composable
                fun decision(action: SignFlowAction, modifier: Modifier) {
                    val positive = action == SignFlowAction.Approve || action == SignFlowAction.Execute
                    val allowed = !positive || intel?.allowed(now) != false
                    val label = when {
                        action == SignFlowAction.Execute -> "Check execution"
                        action == SignFlowAction.Approve && intel?.acknowledged == true -> "Approve anyway"
                        else -> action.placard
                    }
                    OsButton(
                        label, { if (allowed) sign(action) },
                        modifier.testTag("review-${action.name}"),
                        tone = if (positive) ButtonTone.Primary else ButtonTone.Secondary,
                        enabled = !checking && allowed,
                    )
                }
                if (LocalDensity.current.fontScale > 1.2f || SignFlowAction.Execute in choices) {
                    choices.forEach { decision(it, Modifier.fillMaxWidth()) }
                } else Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                    choices.forEach { decision(it, Modifier.weight(1f)) }
                }
                if (!checking) Note("Review with ${Fmt.shortKey(member.value)}")
            }
        }
    }
}
