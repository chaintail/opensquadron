package com.opensquadron.app.feature.swap

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.OsButton

object SwapFeature : Feature {
    override val route = "swap"
    override val title = "Swap"
    override val screenId = "s08"
    override val placement = Placement.Pushed

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val multisig = session.active
        if (multisig == null) {
            Page {
                Note("Choose a squadron to check vault balances and get a quote.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            }
            return
        }
        var index by remember(multisig) { mutableStateOf(0) }
        val app = LocalContext.current.applicationContext
        val scope = SwapScope(multisig, index, session.member, session.endpoints)
        key(scope) {
            val workflow = remember(scope) {
                SwapWorkflow.live(app, scope) { expected ->
                    val current = session.directory.session()
                    AppLock.Main.state.value != LockState.Locked && index == expected.vaultIndex &&
                        current.active == expected.multisig && current.member == expected.member &&
                        current.endpoints == expected.endpoints
                }
            }
            SwapScreen(scope, workflow, session.repositories.market, nav, { index = it }) { swapBalances(scope) }
        }
    }
}
