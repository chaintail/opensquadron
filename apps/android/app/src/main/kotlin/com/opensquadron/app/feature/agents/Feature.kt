@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.opensquadron.app.feature.agents

import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.proposals.displayClock
import com.opensquadron.app.feature.proposals.foreground
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.push.MemberAlerts
import com.opensquadron.app.shell.*
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.delay

object AgentsFeature : Feature {
    override val route = "agents"
    override val title = "Agents"
    override val placement = Placement.Pushed
    override val screenId = "s22"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val session = rememberSquadronSession()
        if (session.active == null) {
            Page {
                Heading("Choose a squadron")
                Note("Agent activity and policies belong to one squadron.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            }
            return
        }
        val desk = rememberAgentDesk(session, nav) ?: return
        BackHandler(desk.page != AgentPage.Overview && !desk.busy) { desk.back() }
        AgentView(desk, displayClock(foreground()), { nav.open("connect") })
    }
}

internal val LocalAgentDesk = staticCompositionLocalOf<AgentDesk?> { null }

/** Hold onto the same review while the wallet is in front. Release private data on other departures. */
@Composable
internal fun rememberAgentDesk(
    session: SquadronSession,
    nav: ShellNavigator,
    focus: ProposalFocus? = null,
): AgentDesk? {
    val lock by AppLock.Main.state.collectAsState()
    val current = session.active ?: return null
    if (lock == LockState.Locked) return null
    val context = LocalContext.current.applicationContext
    val lifecycle = (LocalActivity.current as? ComponentActivity)?.lifecycle
    val worker = rememberCoroutineScope()
    val visible = foreground()
    val scope = AgentScope(current, session.member, session.endpoints)
    val desk = remember(scope, focus, lifecycle) {
        val bridge = MemberAlerts.get(context)
        AgentDesk(
            scope, focus, bridge.trusted, DeviceAgentSource(scope, bridge), worker,
            active = {
                val fresh = session.directory.session()
                AppLock.Main.state.value != LockState.Locked && fresh.active == scope.squad &&
                    fresh.member == scope.member && fresh.endpoints == scope.pair
            },
            resumed = { lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true },
            navigate = { target -> nav.open(target.route) },
        )
    }
    DisposableEffect(desk) { onDispose { desk.close() } }
    LaunchedEffect(desk, visible) {
        desk.checkTime()
        if (visible && !desk.busy && desk.checkedAt == 0L && desk.message == null) desk.refresh()
        while (visible) {
            delay(1_000)
            desk.checkTime()
        }
    }
    return desk
}

@Composable
internal fun AgentSheet(desk: AgentDesk, now: Long, connect: () -> Unit) {
    if (!desk.showing) return
    fun dismiss() {
        desk.showing = false
        desk.close()
    }
    ModalBottomSheet(
        onDismissRequest = ::dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        AgentView(desk, now, { dismiss(); connect() }, ::dismiss)
    }
}
