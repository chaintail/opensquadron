package com.opensquadron.app.feature.squadrons

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.live.LiveRepositories
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.SquadronHeader
import com.opensquadron.app.shell.theme.Glyphs
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.Wordmark
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.Glyph
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.KitGlyph
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import java.net.URI
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import opensquadron.chaincore.model.Address

object SquadronsFeature : Feature, SquadronHeader {
    override val route = "squadrons"
    override val title = "Squadrons"
    override val placement = Placement.Pushed
    override val screenId = "s03"

    @Composable
    override fun Header(nav: ShellNavigator) {
        val current = rememberSquadronSession().current
        Row(
            Modifier.heightIn(min = OsSpacing.touchTarget).testTag("s03-switcher")
                .clickable(role = Role.Button, onClickLabel = "Choose squadron") { nav.open(route) },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(OsSpacing.xs),
        ) {
            if (current == null) Wordmark()
            else Text(current.title, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleLarge,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            KitGlyph(Glyph.Down)
        }
    }

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val session = rememberSquadronSession()
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        var adding by remember { mutableStateOf(false) }
        var selected by remember { mutableStateOf<Address?>(null) }
        var managing by remember { mutableStateOf<Address?>(null) }
        var archived by remember { mutableStateOf(false) }
        var refresh by remember { mutableStateOf(0) }
        val create = ShellRegistry.features.firstOrNull { it.route == "create" && session.member != null }
        val manage = session.saved.firstOrNull { it.address == managing }
        val queue = remember { Semaphore(2) }
        when {
            adding || selected != null -> OpenSquadron(session, nav, initial = selected) { adding = false; selected = null }
            manage != null -> Manage(manage, session) { managing = null }
            else -> Page {
                val visible = session.saved.filterNot { it.archived }.sortedByDescending { it.address == session.active }
                val hidden = session.saved.filter { it.archived }
                if (visible.isEmpty()) {
                    Welcome(
                        member = session.member,
                        onAdd = { adding = true },
                        onWallet = { nav.open(ConnectFeature.route) },
                        onSettings = { nav.open(SettingsFeature.route) },
                        onCreate = create?.let { feature -> { nav.open(feature.route) } },
                    )
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) { Heading("Squadrons") }
                        TextButton(onClick = { refresh++ }, modifier = Modifier.testTag("s03-refresh")) { Text("Refresh") }
                    }
                    Panel {
                        NavRow("Open link or QR", "Proposal or squadron", "s03-add") { adding = true }
                    }
                    if (create != null) {
                        OsButton("Create a squadron", { nav.open(create.route) }, Modifier.testTag("s03-create"), wide = true)
                    }
                    for (entry in visible) key(entry.address, refresh, session.endpoints) {
                        SquadronRow(entry, session, queue, select = { selected = entry.address },
                            manage = { managing = entry.address }, settings = { nav.open(SettingsFeature.route) })
                    }
                    Panel {
                        NavRow("Wallet", session.member?.let { Fmt.shortKey(it.value) } ?: "Connect to find your groups",
                            "s03-wallet") { nav.open(ConnectFeature.route) }
                    }
                }
                if (hidden.isNotEmpty()) {
                    Panel {
                        NavRow("Archived (${hidden.size})", if (archived) "Hide" else "Show", "s03-archived") {
                            archived = !archived
                        }
                        if (archived) for (entry in hidden) {
                            NavRow(entry.title, Fmt.shortKey(entry.address.value), "s03-archived-${entry.address.value}") {
                                managing = entry.address
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun Welcome(
    member: Address?,
    onAdd: () -> Unit,
    onWallet: () -> Unit,
    onSettings: () -> Unit,
    onCreate: (() -> Unit)? = null,
) {
    Panel(Modifier.testTag("s03-empty")) {
        Text("Open a squadron", style = MaterialTheme.typography.headlineMedium)
        Note("Review a proposal or follow a squadron by link, QR image or address. No wallet needed.")
        OsButton("Open link or QR", onAdd, Modifier.testTag("s03-add"), tone = ButtonTone.Pass, wide = true)
        if (onCreate != null) {
            OsButton("Create a squadron", onCreate, Modifier.testTag("s03-create"), wide = true)
        }
    }
    Panel {
        NavRow(if (member == null) "Connect a wallet" else "Your wallet",
            member?.let { Fmt.shortKey(it.value) } ?: "Find groups with your signing key", "s03-wallet", onWallet)
        HorizontalDivider()
        NavRow("Settings", "RPC providers and alerts", "s03-settings", onSettings)
    }
}

/** Local alerts observe a bounded sample. It cannot prove the absence of older votes. */
internal fun recentProposalSummary(proposals: List<opensquadron.chaincore.model.ProposalView>): String {
    val count = proposals.count { LiveRepositories.isPendingProposal(it) }
    return when {
        proposals.isEmpty() -> "No recent results. Check Proposals for earlier votes."
        count == 0 -> "Checked ${proposals.size} recent proposals. Earlier votes may still need you."
        else -> "$count pending in the latest ${proposals.size} results. Check Proposals for earlier votes."
    }
}

@Composable
private fun SquadronRow(
    entry: SavedSquadron,
    session: SquadronSession,
    queue: Semaphore,
    select: () -> Unit,
    manage: () -> Unit,
    settings: () -> Unit,
) {
    val context = LocalContext.current.applicationContext
    var read by remember { mutableStateOf<IdentityRead?>(null) }
    var pending by remember { mutableStateOf<String?>(null) }
    var valuation by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(entry.address, session.endpoints) {
        queue.withPermit {
            val result = readSquadronIdentity(entry.address, session.endpoints)
            read = result
            if (result !is IdentityRead.Verified) return@withPermit
            when (val proposals = session.repositories.proposals.list(entry.address)) {
                is RepositoryResult.EndpointMismatch -> {
                    read = IdentityRead.Mismatch
                    return@withPermit
                }
                is RepositoryResult.Success -> {
                    pending = recentProposalSummary(proposals.value)
                    LocalAlerts(context).refresh(entry.address, proposals.value, result.identity.slot)
                }
                else -> pending = "Pending count unavailable"
            }
            if (portfolioServer != null) {
                val overview = session.repositories.squadrons.overview(entry.address)
                valuation = if (overview is RepositoryResult.Success && overview.value.snapshot.multisig == entry.address) {
                    val model = overview.value
                    val oldest = model.balances.mapNotNull { it.price?.sourceAt ?: it.price?.observedAt }
                        .plus(model.observedAt).min()
                    val now = System.currentTimeMillis()
                    if (oldest <= 0 || oldest > now || model.balances.any { it.price?.stale != false }) {
                        "A current estimate is unavailable"
                    } else {
                        val amount = Fmt.usd(model.navUsd.value, Rounding.HalfEven)
                        "Estimate · $amount · ${URI(portfolioServer).host} · ${Fmt.clock(oldest, now)}"
                    }
                } else "Value unavailable"
            }
        }
    }
    Panel {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(
                Modifier.weight(1f).heightIn(min = OsSpacing.touchTarget).testTag("s03-row-${entry.address.value}")
                    .clickable(enabled = read is IdentityRead.Verified, role = Role.Button,
                        onClickLabel = "Check and open", onClick = select),
                verticalArrangement = Arrangement.spacedBy(OsSpacing.xs),
            ) {
                if (entry.address == session.active) ToneTag(TagTone.You, "Current")
                Text(entry.title, style = MaterialTheme.typography.titleLarge)
                if (entry.name != null) Note(Fmt.shortKey(entry.address.value))
            }
            IconButton(onClick = manage, modifier = Modifier.testTag("s03-manage-${entry.address.value}")) {
                Icon(Glyphs.More, contentDescription = "Manage ${entry.title}")
            }
        }
        when (val result = read) {
            null -> LinearProgressIndicator(Modifier.fillMaxWidth())
            is IdentityRead.Verified -> {
                Text("${result.identity.thresholdText} · ${result.identity.timeLockSeconds} s timelock")
                if (result.identity.authority != null) ToneTag(TagTone.Review, "Config authority")
                Text(pending ?: "Checking proposals…", Modifier.testTag("s03-row-${entry.address.value}-pending"),
                    style = MaterialTheme.typography.labelLarge)
                valuation?.let { Note(it) }
                OsButton("Open", select, wide = true)
            }
            else -> {
                Message(when (result) {
                    IdentityRead.Mismatch -> STOP
                    IdentityRead.Invalid -> "This address isn’t a valid multisig."
                    else -> "Couldn’t verify this squadron. Check your connection and refresh."
                })
                TextButton(onClick = settings) { Text("Check endpoints") }
            }
        }
    }
}

@Composable
private fun Manage(entry: SavedSquadron, session: SquadronSession, close: () -> Unit) {
    val context = LocalContext.current
    var name by remember { mutableStateOf(entry.name.orEmpty()) }
    var showQr by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf(false) }
    BackHandler(onBack = close)
    Page {
        Heading("Manage squadron")
        Panel {
            KeyText(entry.address.value, full = true)
            OutlinedTextField(
                value = name,
                onValueChange = { if (it.length <= 48) name = it },
                label = { Text("Name on this phone") },
                modifier = Modifier.fillMaxWidth().testTag("s03-name"),
                singleLine = true,
            )
            OsButton("Save name", { session.directory.rename(entry.address, name); close() },
                tone = ButtonTone.Pass, wide = true, enabled = readableLabel(name, 48) != entry.name.orEmpty())
        }
        Panel {
            NavRow(if (showQr) "Hide QR" else "Show QR", null, "s03-show-qr") { showQr = !showQr }
            if (showQr) SquadronQr(entry.address)
            NavRow("Share link", "Includes the public address only", "s03-share") {
                try { context.startActivity(Intent.createChooser(AppLinks.shareIntent(AppLink.Squadron(entry.address)), null)) }
                catch (_: RuntimeException) { problem = true }
            }
            if (problem) Message("Sharing unavailable. Copy the address instead.")
        }
        OsButton(if (entry.archived) "Restore" else "Archive", {
            session.directory.archive(entry.address, !entry.archived)
            LocalAlerts(context.applicationContext).clear(entry.address)
            close()
        }, Modifier.testTag("s03-archive"), wide = true)
        TextButton(onClick = close) { Text("Done") }
    }
}
