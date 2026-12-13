package com.opensquadron.app.feature.activity

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.addressbook.Contact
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
            val book = rememberBook(current)
            val contacts = rememberContacts(book)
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
                val export = rememberExport(feed, book)
                ActivityBody(feed, session.member, contacts, store, export, { selection = it }) {
                    if (feed.current() && it.multisig == current) nav.open(it.route)
                }
            }
        }
    }
}

internal class ActivityExport(private val contacts: (() -> List<Contact>)? = null) {
    var pending by mutableStateOf<LedgerExport?>(null)
    var message by mutableStateOf<String?>(null)
    var failed by mutableStateOf(false)
    var launch: (LedgerExport) -> Unit = {}

    fun sameContacts(expected: List<Contact>) =
        contacts?.let { read -> runCatching { read() == expected }.getOrDefault(false) } ?: true

    fun finish(text: String?, problem: Boolean = false, expected: LedgerExport? = pending) {
        if (pending !== expected) return
        pending = null
        message = text
        failed = problem
    }
}

private const val EXPORT_CHANGED = "Activity changed. Review the entries and choose your export options again."

@Composable
internal fun rememberExport(feed: ActivityFeed, book: AddressBook): ActivityExport {
    val resolver = LocalContext.current.contentResolver
    val work = rememberCoroutineScope()
    val export = remember(feed, book) { ActivityExport(book::list) }
    DisposableEffect(export) {
        onDispose { export.finish(null) }
    }
    SideEffect {
        export.launch = { ledger ->
            if (export.pending == null && ledger.scope == feed.scope && feed.current()) {
                export.pending = ledger
                export.message = null
            }
        }
    }

    // One document request gets one registration. A delayed URI for a cancelled file
    // cannot be delivered to the next export, even when its format is identical.
    val ledger = export.pending
    if (ledger != null) key(ledger) {
        val mime = if (ledger.format == LedgerFormat.CSV) "text/csv" else "application/json"
        val contract = remember { ActivityResultContracts.CreateDocument(mime) }
        var handled by remember { mutableStateOf(false) }
        fun current() = export.pending === ledger && ledger.scope == feed.scope && feed.current() && ledger.current()
        fun write(uri: Uri?) {
            if (handled || export.pending !== ledger) return
            handled = true
            if (uri == null) {
                export.finish(null, expected = ledger)
                return
            }
            if (!current()) {
                export.finish(EXPORT_CHANGED, true, ledger)
                return
            }
            work.launch {
                try {
                    withContext(Dispatchers.IO) {
                        require(uri.scheme == "content" && current())
                        val stream = requireNotNull(resolver.openOutputStream(uri, "wt"))
                        stream.bufferedWriter(Charsets.UTF_8).use { out ->
                            ledger.write(out) {
                                ensureActive()
                                export.pending === ledger && feed.current()
                            }
                        }
                    }
                    val count = if (ledger.rows.size == 1) "one entry" else "${ledger.rows.size} entries"
                    export.finish("Saved $count as ${ledger.format.name}.", expected = ledger)
                } catch (failure: CancellationException) {
                    throw failure
                } catch (_: Exception) {
                    export.finish("Couldn’t finish saving. The file may be incomplete.", true, ledger)
                }
            }
        }
        val picker = rememberLauncherForActivityResult(contract, ::write)
        LaunchedEffect(ledger) {
            try {
                if (current()) picker.launch(ledger.name) else export.finish(EXPORT_CHANGED, true, ledger)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                export.finish("Couldn’t open the file picker.", true, ledger)
            }
        }
    }
    return export
}
