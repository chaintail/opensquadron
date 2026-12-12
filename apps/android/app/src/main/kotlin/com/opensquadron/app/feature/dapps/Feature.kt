package com.opensquadron.app.feature.dapps

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.proposals.foreground
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.feature.swap.SeparateSwap
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.SwapScreen
import com.opensquadron.app.feature.swap.SwapWorkflow
import com.opensquadron.app.feature.swap.swapBalances
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.CancellationException
import opensquadron.chaincore.model.SquadronSnapshot

object AppsFeature : Feature {
    override val route = "apps"
    override val title = "Apps"
    override val screenId = "s25-apps"
    override val placement = Placement.Tab
    override val order = 30
    override val glyph = Icons.Filled.Search

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        if (session.active == null) {
            Page {
                Heading("Apps")
                Note("Open a squadron to browse with a verified vault address.")
                OsButton("Choose squadron", { nav.open("squadrons") }, wide = true, tone = ButtonTone.Primary)
            }
            return
        }
        key(session) { AppsDestination(session, nav) }
    }
}

internal fun SquadronSession.stillSelected(): Boolean {
    val now = directory.session()
    return AppLock.Main.state.value != LockState.Locked && active == now.active &&
        member == now.member && endpoints == now.endpoints
}

/** The site never selects the RPC, the squadron, the fee payer or the permitted vault. */
internal suspend fun verifiedSquad(session: SquadronSession): SquadronSnapshot {
    val selected = requireNotNull(session.active)
    enforce(session.stillSelected(), BrowserIssue.Session)
    DualTransferRpc(session.endpoints).mainnet()
    val snapshot = (session.repositories.squadrons.snapshot(selected) as? RepositoryResult.Success)?.value
        ?: throw BrowserRefusal(BrowserIssue.Verification)
    BrowserVault.available(snapshot, selected)
    enforce(session.stillSelected(), BrowserIssue.Session)
    return snapshot
}

@Composable
private fun AppsDestination(session: SquadronSession, nav: ShellNavigator) {
    var revision by remember { mutableIntStateOf(0) }
    var squad by remember { mutableStateOf<SquadronSnapshot?>(null) }
    var problem by remember { mutableStateOf<BrowserIssue?>(null) }
    var visit by remember { mutableStateOf<BrowserVisit?>(null) }
    var selected by remember { mutableStateOf<BrowserVault?>(null) }
    var editor by remember { mutableStateOf<SwapScope?>(null) }
    var draft by remember { mutableStateOf<SeparateSwap?>(null) }
    val visible = foreground()

    fun close() {
        visit?.close()
        visit = null
        revision++
    }

    fun openSwap(details: SeparateSwap?) {
        val vault = selected ?: return
        val context = SwapScope(vault.multisig, vault.index, session.member, session.endpoints)
        close()
        if (!visible || !session.stillSelected() || (details != null && details.scope != context)) return
        draft = details
        editor = context
    }

    fun closeEditor() {
        editor = null
        draft = null
        revision++
    }

    LaunchedEffect(visible, revision) {
        if (!visible) return@LaunchedEffect
        if (!session.stillSelected()) {
            close()
            session.directory.walletChanged()
            return@LaunchedEffect
        }
        if (visit != null || editor != null) return@LaunchedEffect
        squad = null
        problem = null
        try {
            val fresh = verifiedSquad(session)
            val available = BrowserVault.available(fresh, requireNotNull(session.active))
            selected = selected?.takeIf { it in available } ?: available.first()
            squad = fresh
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            problem = (failure as? BrowserRefusal)?.issue ?: BrowserIssue.Verification
        }
    }
    val current = visit
    val scope = editor
    if (scope != null) key(scope) {
        BackHandler { closeEditor() }
        val app = LocalContext.current.applicationContext
        val workflow = remember(scope) {
            SwapWorkflow.live(app, scope) { expected -> editor == expected && session.stillSelected() }
        }
        Column {
            TextButton(onClick = ::closeEditor) { Text("Back to Apps") }
            SwapScreen(scope, workflow, session.repositories.market, nav, { editor = scope.copy(vaultIndex = it) }, draft) {
                swapBalances(scope)
            }
        }
    } else if (current == null) {
        AppsLauncher(
            squad = squad,
            vault = selected,
            member = session.member,
            problem = problem,
            pick = { selected = it },
            settings = { nav.open("settings") },
            connect = { nav.open("connect") },
            refresh = { revision++ },
            swap = { openSwap(null) },
            open = { site, vault ->
                if (visible && session.stillSelected() && selected == vault && squad?.let(vault::matches) == true) {
                    visit = BrowserVisit(site, vault, session.member, session::stillSelected)
                } else revision++
            },
        )
    } else key(current) {
        BrowserScreen(current, session, visible, ::close, ::openSwap) { receipt ->
            close()
            val vault = current.vault
            when {
                receipt.confirmed -> nav.open("proposal/${vault.multisig.value}/${receipt.index}")
                receipt.swap -> openSwap(null)
                else -> nav.open("send/${vault.multisig.value}/${vault.index}")
            }
        }
    }
}
