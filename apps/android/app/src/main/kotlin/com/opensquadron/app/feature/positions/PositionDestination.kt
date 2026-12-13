package com.opensquadron.app.feature.positions

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.proposals.Segments
import com.opensquadron.app.feature.risk.RiskFeature
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.portfolioServer
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.feature.swap.SwapResult
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.VaultButton
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun PositionDestination(nav: ShellNavigator, provider: @Composable (() -> Unit) -> Unit) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val session = rememberSquadronSession()
    val squad = session.active
    if (squad == null) {
        Page {
            Note("Choose a squadron to see positions and plan a hedge.")
            OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
        }
        return
    }
    val app = LocalContext.current.applicationContext
    var report by remember(squad) { mutableStateOf(false) }
    var vaultIndex by remember(squad) { mutableStateOf(0) }
    if (report) {
        BackHandler { report = false }
        provider { report = false }
    } else {
        val scope = SwapScope(squad, vaultIndex, session.member, session.endpoints)
        key(scope) {
            val workflow = remember(scope) {
                PositionWorkflow.live(app, scope) { expected ->
                    val current = session.directory.session()
                    AppLock.Main.state.value != LockState.Locked && !report && vaultIndex == expected.vaultIndex &&
                        current.active == expected.multisig && current.member == expected.member && current.endpoints == expected.endpoints
                }
            }
            PositionPage(workflow, nav, { vaultIndex = it }, if (portfolioServer == null) null else ({ report = true }))
        }
    }
}

@Composable
internal fun PositionPage(
    workflow: PositionWorkflow, nav: ShellNavigator, select: (Int) -> Unit, report: (() -> Unit)?,
) {
    val scope = workflow.scope
    val work = rememberCoroutineScope()
    var snapshot by remember { mutableStateOf<JupiterSnapshot?>(null) }
    var review by remember { mutableStateOf<PositionReview?>(null) }
    var result by remember { mutableStateOf<SwapResult?>(null) }
    var selected by remember { mutableStateOf<JupContract?>(null) }
    var hedge by remember { mutableStateOf(false) }
    var inputs by remember { mutableStateOf(HedgeInputs(50, 4)) }
    var slip by remember { mutableStateOf(50) }
    var issue by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf<String?>("Checking the vault and Jupiter markets…") }
    var reload by remember { mutableStateOf(0) }
    var now by remember { mutableStateOf(workflow.now()) }

    fun back() {
        issue = null
        if (review != null) review = null
        else {
            selected = null
            hedge = false
        }
    }
    BackHandler(enabled = busy == null && result == null && (selected != null || review != null || hedge), onBack = ::back)

    fun refresh() {
        issue = null
        result = null
        review = null
        snapshot = null
        reload++
    }

    suspend fun recover(failure: Exception) {
        if (failure is CancellationException) throw failure
        review = null
        issue = transferProblem(failure)
        try {
            workflow.pending()?.let { result = SwapResult.Pending(it) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (unreadable: Exception) {
            issue = transferProblem(unreadable)
            snapshot = null
        }
    }

    fun run(label: String, block: suspend () -> Unit) {
        if (busy != null) return
        busy = label
        issue = null
        work.launch {
            try { block() } catch (failure: Exception) { recover(failure) } finally { busy = null }
        }
    }

    LaunchedEffect(workflow) {
        while (true) {
            now = workflow.now()
            delay(1_000)
        }
    }
    LaunchedEffect(reload) {
        try {
            busy = "Checking the vault and Jupiter markets…"
            val pending = workflow.pending()
            if (pending != null) {
                result = if (workflow.owns(pending)) workflow.reconcile(pending) else SwapResult.Pending(pending)
            } else {
                val refreshed = workflow.snapshot()
                snapshot = refreshed
                if (selected != null && refreshed.positions.none { it.contract == selected }) {
                    selected = null
                    issue = "The selected position is no longer open."
                }
                now = workflow.now()
            }
        } catch (failure: Exception) { recover(failure) } finally { busy = null }
    }

    val state = snapshot
    val ready = review
    val receipt = result
    val progress = busy
    key(reload, progress != null, ready, receipt, selected, hedge) {
        Page {
            if (progress != null) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note(progress)
            } else if (receipt != null) {
                issue?.let { Message(it) }
                PositionReceipt(receipt, workflow, nav, ::refresh) { attempt ->
                    run("Checking the saved proposal…") { result = workflow.reconcile(attempt) }
                }
            } else if (ready != null) {
                TradeReview(ready, workflow.remaining(ready, now), ::back, ::refresh) {
                    run("Checking the market and both simulations…") {
                        result = workflow.submit(ready) { busy = it }
                        review = null
                    }
                }
            } else {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    VaultButton(scope, select)
                    TextButton(onClick = ::refresh, modifier = Modifier.testTag("s19-refresh")) { Text("Refresh") }
                }
                issue?.let { Message(it, modifier = Modifier.testTag("s19-problem")) }
                if (state == null) {
                    Note("Both providers must confirm this vault, custody accounts and price feeds.")
                    OsButton("Check providers", { nav.open(SettingsFeature.route) }, wide = true)
                } else {
                    if (selected == null) Segments(listOf("Positions", "SOL hedge"), if (hedge) 1 else 0) {
                        hedge = it == 1
                        slip = if (hedge) 50 else 100
                        issue = null
                    }
                    if (hedge || selected != null) {
                        TradeEditor(state, selected, inputs, slip, now, workflow, nav,
                            onInputs = { inputs = it; issue = null }, onSlip = { slip = it; issue = null },
                            refresh = ::refresh, back = ::back,
                        ) { plan ->
                            run("Verifying the proposal and simulating the request…") {
                                val source = if (plan == null) workflow.snapshot() else state
                                snapshot = source
                                val current = plan ?: selected?.let { source.close(it, slip, workflow.now()) }
                                    ?: source.hedge(inputs, slip, workflow.now())
                                review = workflow.preview(source, current)
                                now = workflow.now()
                            }
                        }
                    } else {
                        JupiterPortfolio(state, now, nav) {
                            selected = it
                            slip = 100
                            issue = null
                        }
                    }
                }
                if (!hedge && selected == null || state == null) {
                    if (report != null) OsButton("All venues report", report, wide = true)
                    OsButton("View risk", { nav.open(RiskFeature.route) }, wide = true)
                    PositionHandoff(scope)
                }
            }
        }
    }
}

@Composable
private fun PositionHandoff(scope: SwapScope) {
    var show by remember { mutableStateOf(false) }
    TextButton(onClick = { show = !show }, modifier = Modifier.testTag("s19-other")) {
        Text(if (show) "Hide other venues" else "Phoenix and other venues")
    }
    if (show) Panel {
        Heading("Other venues")
        Note("Phoenix orders require a verified trader and order book. Review supported Phoenix positions on the web.")
        Note("Percolator’s listed markets have settled. Check settlement at the venue.")
        Note("Copy this link into a browser. It contains the squadron address only.")
        KeyText("https://${BuildConfig.WEB_HOST}/s/${scope.multisig.value}/positions", full = true)
    }
}

@Composable
internal fun PositionPermission(nav: ShellNavigator) {
    Note(NO_PROPOSER)
    OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true, tone = ButtonTone.Secondary)
}
