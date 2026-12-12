package com.opensquadron.app.feature.activity

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.addressbook.rememberBook
import com.opensquadron.app.feature.addressbook.rememberContacts
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

object ActivityFeature : Feature {
    override val route = "activity"
    override val title = "Activity"
    override val placement = Placement.Pushed
    override val screenId = "s15"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val current = session.active
        if (current == null) {
            Page {
                Note("Choose a squadron to see its history.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            }
        } else key(current, session.member, session.endpoints) {
            var selection by remember { mutableStateOf(ActivityScope(current)) }
            val app = LocalContext.current.applicationContext
            val store = remember { ActivityLabels(app, current, session.member) }
            val contacts = rememberContacts(rememberBook(current))
            val reader = remember { DeviceActivity(session.endpoints) }
            key(selection) {
                val work = rememberCoroutineScope()
                val feed = remember {
                    ActivityFeed(selection, reader, work) {
                        val fresh = session.directory.session()
                        AppLock.Main.state.value != LockState.Locked && fresh.active == current &&
                            session.member == fresh.member && fresh.endpoints == session.endpoints
                    }
                }
                LaunchedEffect(feed) { feed.load() }
                BackHandler(enabled = feed.selected != null) { feed.back() }
                val export = rememberExport(feed)
                ActivityBody(feed, session.member, contacts, store, export, { selection = it }) {
                    if (feed.current() && it.multisig == current) nav.open(it.route)
                }
            }
        }
    }
}

internal class ActivityExport {
    var pending by mutableStateOf<LedgerExport?>(null)
    var message by mutableStateOf<String?>(null)
    var failed by mutableStateOf(false)
    var launch: (LedgerExport) -> Unit = {}

    fun finish(text: String?, problem: Boolean = false) {
        pending = null
        message = text
        failed = problem
    }
}

@Composable
private fun rememberExport(feed: ActivityFeed): ActivityExport {
    val resolver = LocalContext.current.contentResolver
    val work = rememberCoroutineScope()
    val export = remember(feed) { ActivityExport() }
    fun write(uri: Uri?, selected: LedgerFormat) {
        val ledger = export.pending ?: return
        if (uri == null || ledger.format != selected || !feed.current() || ledger.scope != feed.scope) {
            export.finish(null)
            return
        }
        work.launch {
            try {
                withContext(Dispatchers.IO) {
                    require(uri.scheme == "content" && feed.current())
                    val stream = requireNotNull(resolver.openOutputStream(uri, "wt"))
                    stream.bufferedWriter(Charsets.UTF_8).use { out ->
                        ledger.write(out) {
                            ensureActive()
                            feed.current()
                        }
                    }
                }
                export.finish("Saved ${ledger.rows.size} entries as ${selected.name}.")
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                export.finish("Couldn’t finish saving. The file may be incomplete.", problem = true)
            }
        }
    }
    val csv = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { write(it, LedgerFormat.CSV) }
    val json = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { write(it, LedgerFormat.JSON) }
    SideEffect {
        export.launch = { ledger ->
            if (export.pending == null && ledger.scope == feed.scope && feed.current()) {
                export.pending = ledger
                export.message = null
                try {
                    if (ledger.format == LedgerFormat.CSV) csv.launch(ledger.name) else json.launch(ledger.name)
                } catch (_: Exception) {
                    export.finish("Couldn’t open the file picker.", problem = true)
                }
            }
        }
    }
    return export
}
