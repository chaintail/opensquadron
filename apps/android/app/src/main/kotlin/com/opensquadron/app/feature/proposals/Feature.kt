package com.opensquadron.app.feature.proposals

import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.feature.sign.PendingSubmissionStore
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import opensquadron.chaincore.model.Address

object ProposalsFeature : Feature {
    override val route = "proposals"
    override val title = "Proposals"
    override val placement = Placement.Tab
    override val order = 20
    override val screenId = "s09"
    override val glyph = Icons.Filled.CheckCircle

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val address = session.active
        if (address == null) {
            Page {
                Heading("Proposals")
                Note("Open a squadron to see its votes and history.")
                OsButton("Choose squadron", { nav.open("squadrons") }, tone = ButtonTone.Primary, wide = true)
            }
            return
        }
        // Never retain a previous squadron’s rows, filters or permissions across a scope change.
        key(session) {
            val app = LocalContext.current.applicationContext
            val pending = remember(app) { PendingSubmissionStore.preferences(app) }
            ProposalInbox(
                address, session.member, listOf(session.endpoints.primary, session.endpoints.secondary),
                session.repositories, foreground(), settings = { nav.open("settings") }, open = { nav.open(it.route) },
                pending = pending,
            )
        }
    }
}

@Composable
internal fun ProposalInbox(
    address: Address,
    member: Address?,
    endpoints: List<String>,
    repositories: DataRepositories,
    visible: Boolean,
    settings: () -> Unit,
    open: (ProposalTarget) -> Unit,
    pending: PendingSubmissionStore? = null,
) {
    key(address, member, endpoints, repositories) {
        var state by remember { mutableStateOf(ProposalQueue(address, member, expectedEndpoints = endpoints)) }
        var refresh by remember { mutableIntStateOf(0) }
        var earlier by remember { mutableStateOf(false) }
        LaunchedEffect(visible, refresh) {
            if (!visible) return@LaunchedEffect
            while (true) {
                val append = earlier
                earlier = false
                state = state.copy(refreshing = true)
                val checked = loadQueue(state, repositories, append)
                currentCoroutineContext().ensureActive()
                state = checked
                // Don't discard earlier pages underneath the reader. Refresh explicitly starts at the head.
                if (append || checked.warning != null) break
                delay(45_000)
            }
        }
        // A device receipt can be older than every row loaded, even if the first page
        // failed. Show only this key’s requests until a checked roster grants execution.
        val notices = remember(pending, visible, refresh, state.refreshing, state.warning, state.member) {
            if (visible && member != null) pending?.notices(address, member,
                otherExecutions = !state.refreshing && state.warning == null && state.member?.execute == true,
            ).orEmpty() else emptyList()
        }
        ProposalList(
            queue = state,
            notices = notices,
            now = displayClock(visible),
            refresh = { earlier = false; refresh++ },
            settings = settings,
            open = open,
            earlier = { earlier = true; refresh++ },
        )
    }
}

@Composable
internal fun foreground(): Boolean {
    val lifecycle = (LocalActivity.current as? ComponentActivity)?.lifecycle ?: return true
    var visible by remember(lifecycle) { mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, _ ->
            visible = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    return visible
}

@Composable
internal fun displayClock(visible: Boolean): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(visible) {
        while (visible) {
            now = System.currentTimeMillis()
            delay(1_000)
        }
    }
    return now
}
