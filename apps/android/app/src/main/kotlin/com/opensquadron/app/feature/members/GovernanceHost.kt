package com.opensquadron.app.feature.members

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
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
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.swap.SWAP_PENDING
import com.opensquadron.app.feature.swap.SwapFeature
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.send.DeviceTransferJournal
import com.opensquadron.app.feature.send.SendFeature
import com.opensquadron.app.feature.send.UNAVAILABLE
import com.opensquadron.app.feature.send.sol
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.SquadronSession
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.SquadronCreation

internal class GovernanceFlow(
    val workflow: GovernanceWorkflow,
    val key: JournalKey,
    private val scope: CoroutineScope,
) {
    var snapshot by mutableStateOf<GovernanceSnapshot?>(null)
    var review by mutableStateOf<GovernanceReview?>(null)
        private set
    var busy by mutableStateOf<String?>("Checking status…")
        private set
    var result by mutableStateOf<GovernanceResult?>(null)
        private set
    var issue by mutableStateOf<String?>(null)
    var refresh by mutableStateOf(0)
        private set
    private var signer: CreationSigner? = null

    fun edit() {
        review = null
        signer = null
        issue = null
    }

    fun reload() { if (busy == null) refresh++ }

    private suspend fun run(label: String, work: suspend () -> Unit) {
        busy = label
        issue = null
        try {
            work()
        } catch (failure: Exception) {
            val problem = transferProblem(failure)
            edit()
            issue = problem
            try {
                workflow.pending(key)?.let { result = GovernanceResult.Pending(it) }
            } catch (storage: Exception) {
                result = GovernanceResult.Stopped(transferProblem(storage))
            }
        } finally {
            busy = null
        }
    }

    fun launch(label: String, work: suspend () -> Unit) {
        if (busy != null) return
        busy = label
        scope.launch { run(label, work) }
    }

    suspend fun start(load: suspend () -> Unit) {
        edit()
        result = null
        snapshot = null
        run("Verifying accounts…") {
            val previous = workflow.pending(key)
            if (previous == null) load() else result = workflow.reconcile(previous)
        }
    }

    suspend fun preview(plan: GovernancePlan, creationSigner: CreationSigner? = null) {
        require(plan.order.key == key)
        review = workflow.preview(plan)
        signer = creationSigner
    }

    fun propose(snapshot: GovernanceSnapshot, actor: Address, request: ChangeRequest) {
        launch("Checking the change and simulating costs…") {
            preview(GovernancePlan.config(snapshot, actor, request))
        }
    }

    fun submit() {
        val ready = review ?: return
        launch("Checking the review…") {
            result = workflow.submit(ready, signer) { busy = it }
            edit()
        }
    }

    suspend fun follow(pending: GovernanceAttempt) {
        if (issue != null) return
        repeat(3) {
            delay(3_000)
            if (busy != null || result !is GovernanceResult.Pending) return
            try {
                result = workflow.reconcile(pending)
            } catch (failure: Exception) {
                issue = transferProblem(failure)
                return
            }
        }
    }
}

@Composable
internal fun GovernanceDestination(
    creating: Boolean = false,
    nav: ShellNavigator,
    content: @Composable (GovernanceFlow, SquadronSession) -> Unit,
) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val session = rememberSquadronSession()
    val current = session.active
    val member = session.member
    val app = LocalContext.current.applicationContext
    if (creating && member == null) {
        Page {
            Heading("Start with your wallet")
            Note("Connect the wallet you want to include as a member. It will pay the creation costs.")
            OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, tone = ButtonTone.Pass, wide = true)
        }
    } else if (!creating && current == null) {
        Page {
            Note("Open a squadron to check its members and policies.")
            OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
        }
    } else key(current, member, session.endpoints, creating) {
        val work = rememberCoroutineScope()
        val flow = remember {
            val key = if (creating) JournalKey.Creation(requireNotNull(member).value)
                else JournalKey.Config(requireNotNull(current).value)
            val workflow = GovernanceWorkflow.live(app, DeviceGovernanceRpc(session.endpoints)) { order ->
                val fresh = session.directory.session()
                AppLock.Main.state.value != LockState.Locked && fresh.active == current &&
                    fresh.endpoints == session.endpoints && fresh.member == member && member?.value == order.creator &&
                    (if (order is SquadronCreation) creating else !creating && current?.value == order.multisig)
            }
            GovernanceFlow(workflow, key, work)
        }
        content(flow, session)
    }
}

@Composable
internal fun GovernancePage(
    flow: GovernanceFlow,
    nav: ShellNavigator,
    load: suspend () -> Unit,
    openCreated: ((GovernanceAttempt) -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    LaunchedEffect(flow.refresh) { flow.start(load) }
    val outcome = flow.result
    val pending = (outcome as? GovernanceResult.Pending)?.attempt
    LaunchedEffect(pending) { pending?.let { flow.follow(it) } }
    val review = flow.review
    BackHandler(enabled = review != null && flow.busy == null, onBack = flow::edit)
    val problem = flow.issue
    key(flow.refresh, review != null, outcome?.javaClass) {
        Page {
            when {
                flow.busy != null -> Panel {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note(flow.busy.orEmpty())
                }
                outcome is GovernanceResult.Confirmed -> {
                    val attempt = outcome.attempt
                    Heading(if (attempt.index == null) "Squadron created" else "Proposal #${attempt.index} created")
                    Note("Verified on both providers at slot ${outcome.slot}.")
                    problem?.let { Message(it) }
                    if (attempt.index == null) {
                        OsButton("Open squadron", { openCreated?.invoke(attempt) }, Modifier.testTag("gov-open"),
                            tone = ButtonTone.Pass, wide = true, enabled = openCreated != null)
                    } else {
                        Note("A separate vote and execution are required for this change to take effect.")
                        val route = AppLinks.resolveRoute(AppLink.Proposal(Address(attempt.multisig), U64(attempt.index)),
                            ShellRegistry.features)
                        if (route != null) OsButton("View proposal", { nav.open(route) }, tone = ButtonTone.Pass, wide = true)
                    }
                    GovernanceReceipt(attempt, outcome.signatureVerified)
                    OsButton("Done", nav::back, wide = true)
                }
                pending != null -> {
                    Heading("Waiting for confirmation")
                    Note("This request may have reached the network. Check its status before trying again.")
                    problem?.let { Message(it) }
                    if (problem == RECEIPT_OWNER) OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
                    else OsButton("Check status", flow::reload, Modifier.testTag("gov-retry"), tone = ButtonTone.Pass, wide = true)
                    GovernanceReceipt(pending, false)
                }
                outcome is GovernanceResult.Stopped -> {
                    Message(outcome.reason)
                    OsButton("Review again", flow::reload, wide = true)
                }
                review != null -> GovernanceReviewPage(review, flow::edit, flow::submit)
                else -> {
                    if (problem != null) GovernanceProblem(problem, flow::reload, nav, flow.key)
                    content()
                }
            }
        }
    }
}

@Composable
internal fun GovernanceProblem(problem: String, refresh: () -> Unit, nav: ShellNavigator, key: JournalKey? = null) {
    Message(problem, modifier = Modifier.testTag("gov-problem"))
    if (problem == STOP || problem == UNAVAILABLE || problem == NO_LIMITS_READ) {
        OsButton("Check endpoints", { nav.open(SettingsFeature.route) }, wide = true)
    }
    if (problem == SWAP_PENDING) OsButton("Check swap status", { nav.open(SwapFeature.route) }, wide = true)
    if (problem == RECEIPT_OWNER) OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
    if (problem == SEND_PENDING && key is JournalKey.Config) {
        val app = LocalContext.current.applicationContext
        val previous = remember(key) { runCatching { DeviceTransferJournal(app).load(key.multisig) }.getOrNull() }
        if (previous != null) {
            OsButton("Check transfer status", {
                nav.open(SendFeature.routeTo(Address(key.multisig), previous.proposal.vaultIndex))
            }, wide = true)
        }
    }
    OsButton("Refresh", refresh, wide = true)
}

@Composable
private fun GovernanceReceipt(attempt: GovernanceAttempt, verified: Boolean) {
    Panel(Modifier.testTag("gov-receipt")) {
        Note("Squadron")
        KeyText(attempt.multisig, full = true)
        attempt.proposal?.let {
            Note("Proposal")
            KeyText(it, full = true)
        }
        Note("Signing wallet")
        KeyText(attempt.creator, full = true)
        attempt.signature?.let {
            Note(if (verified) "Confirmed signature" else "Expected signature")
            KeyText(it.value, full = true)
        }
        Note("Reviewed wallet cost · ${sol(attempt.cost.total)}")
        Note("Review SHA-256")
        KeyText(attempt.payload, full = true)
    }
}
