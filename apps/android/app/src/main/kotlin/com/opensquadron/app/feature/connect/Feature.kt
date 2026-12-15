package com.opensquadron.app.feature.connect

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.seeker.SeekerHelp
import com.opensquadron.app.feature.seeker.SeekerMark
import com.opensquadron.app.feature.seeker.SeekerSetup
import com.opensquadron.app.feature.seeker.installedWallets
import com.opensquadron.app.feature.seeker.rememberWalletList
import com.opensquadron.app.feature.seeker.seekerHelp
import com.opensquadron.app.feature.seeker.seekerPhone
import com.opensquadron.app.feature.sign.SignTransactionVerifier
import com.opensquadron.app.feature.sign.VerifiedEvidenceStore
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.OpenSquadron
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.readableLabel
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.KeyCheck
import com.opensquadron.app.wallet.ConnectOutcome
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.WalletApp
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletPicker
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

object ConnectFeature : Feature {
    override val route = "connect"
    override val title = "Wallet"
    override val placement = Placement.Menu
    override val order = 10
    override val screenId = "s01"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val context = LocalContext.current
        val app = context.applicationContext
        val session = rememberSquadronSession()
        val bridge = remember(app) {
            WalletBridge(MwaWalletTransport.Main, SignTransactionVerifier(VerifiedEvidenceStore()),
                PreferencesAuthorizationStore(app), trips = AppLock.Main)
        }
        var switching by remember { mutableStateOf(false) }
        var watching by remember { mutableStateOf(false) }
        var finding by remember { mutableStateOf(false) }
        var confirm by remember { mutableStateOf(false) }
        var reload by remember { mutableStateOf(0) }
        val list = rememberWalletList(reload)
        val phone = remember { seekerPhone() }
        val lock by AppLock.Main.state.collectAsState()
        val connection = bridge.authorization?.takeIf { it.account.address == session.member?.value }
        val help = seekerHelp(phone, list, connection.takeUnless { switching })
        var problem by remember { mutableStateOf<String?>(null) }
        var pending by remember { mutableStateOf<WalletApp?>(null) }
        var request by remember { mutableStateOf<Job?>(null) }
        val scope = rememberCoroutineScope()
        val cancel = {
            request?.cancel()
            problem = "Connection cancelled. No transaction was requested."
        }
        LaunchedEffect(lock, pending) {
            if (lock == LockState.Locked && pending != null) cancel()
        }
        if (watching || finding) {
            OpenSquadron(session, nav, searchFirst = finding) { watching = false; finding = false }
            return
        }
        BackHandler(enabled = switching || confirm || pending != null) {
            if (pending != null) cancel() else { switching = false; confirm = false; problem = null }
        }
        Page {
            if (session.member == null || switching) {
                Heading(if (switching) "Switch wallet" else "Connect a wallet")
                Note("Your wallet keeps your key. Connecting won’t approve a transaction.")
                if (help != SeekerHelp.Setup || !list?.apps.isNullOrEmpty() || pending != null) {
                    WalletChoices(list?.apps, pending, reload = { reload++ }, phone = phone,
                        failed = list?.failed == true, cancel = cancel) { wallet ->
                        if (pending != null || lock == LockState.Locked) return@WalletChoices
                        problem = null
                        pending = wallet
                        request = scope.launch {
                            try {
                                val outcome = bridge.connect(wallet) {
                                    val current = installedWallets(app)
                                    pending == wallet && wallet in current.apps && AppLock.Main.state.value != LockState.Locked
                                }
                                when (outcome) {
                                    is ConnectOutcome.Connected -> {
                                        if (session.member != null && session.member.value != outcome.authorization.account.address) {
                                            LocalAlerts(app).enable(false)
                                        }
                                        session.directory.walletChanged()
                                        switching = false
                                    }
                                    else -> problem = connectProblem(outcome)
                                }
                            } finally {
                                pending = null
                                reload++
                            }
                        }
                    }
                }
                problem?.let { Message(it) }
                if (switching) {
                    TextButton(onClick = { switching = false; problem = null }, enabled = pending == null) {
                        Text("Keep current wallet")
                    }
                }
                if (pending == null && help != null) SeekerSetup(help) { reload++ }
            } else {
                Panel(Modifier.testTag("s01-key")) {
                    val available = list?.apps?.any { it.packageName == connection?.walletPackage } == true
                    if (available && help != SeekerHelp.Unavailable) ToneTag(TagTone.Pass, "Connected")
                    else ToneTag(TagTone.Muted, "Saved key")
                    Heading("Your key")
                    KeyText(session.member.value, full = true)
                    if (!available && list != null && help != SeekerHelp.Unavailable) {
                        Note("Couldn’t confirm your wallet is available. Switch wallets to reconnect.")
                    }
                    if (connection != null && available && !confirm && lock != LockState.Locked) {
                        androidx.compose.runtime.key(connection.account.address, connection.walletPackage) {
                            VerifyKey(connection, bridge)
                        }
                    }
                    if (confirm) {
                        Note("Disconnect on this phone and turn off local alerts? Saved squadrons stay on this device.")
                        OsButton("Disconnect", {
                            bridge.forget()
                            LocalAlerts(app).enable(false)
                            session.directory.walletChanged()
                            confirm = false
                            problem = null
                        }, Modifier.testTag("s01-confirm"), tone = ButtonTone.Danger, wide = true)
                        TextButton(onClick = { confirm = false }) { Text("Cancel") }
                    } else {
                        OsButton("Switch wallet", { switching = true; reload++ }, Modifier.testTag("s01-switch"), wide = true)
                        TextButton(onClick = { confirm = true }, modifier = Modifier.testTag("s01-disconnect")) {
                            Text("Disconnect", color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
                if (!confirm) {
                    Panel {
                        NavRow("Find with my key", "Search for groups you belong to", "s01-discovered") { finding = true }
                        if (session.saved.isNotEmpty()) {
                            NavRow("Saved squadrons", null, "s01-saved") { nav.open(SquadronsFeature.route) }
                        }
                    }
                    if (help != null && connection != null) SeekerSetup(help) { reload++ }
                }
            }
            if (pending == null && !switching && !confirm) {
                Panel {
                    NavRow("Open link or QR", "Review a proposal or watch a squadron", "s01-watch") { watching = true }
                }
                TextButton(onClick = {
                    try {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/chaintail/opensquadron")))
                    } catch (_: RuntimeException) {
                        problem = "No browser available."
                    }
                }) { Text("Source code · AGPL-3.0") }
                if (session.member != null) problem?.let { Message(it) }
            }
        }
    }
}

@Composable
internal fun WalletChoices(
    wallets: List<WalletApp>?,
    pending: WalletApp?,
    reload: () -> Unit,
    phone: Boolean = seekerPhone(),
    failed: Boolean = false,
    cancel: (() -> Unit)? = null,
    choose: (WalletApp) -> Unit,
) {
    Panel {
        when {
            pending != null -> {
                Text(readableLabel(pending.label, 60).ifEmpty { pending.packageName }, style = MaterialTheme.typography.titleMedium)
                Note(pending.packageName)
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("Confirm the connection in your wallet.", Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                if (cancel != null) TextButton(onClick = cancel, modifier = Modifier.testTag("s01-cancel-wallet")) {
                    Text("Cancel connection")
                }
            }
            wallets == null -> Note("Looking for wallets…")
            failed -> {
                Message("Couldn’t check installed wallets.")
                OsButton("Check again", reload, Modifier.testTag("s01-reload"), wide = true)
            }
            wallets.isEmpty() -> {
                Text("No compatible wallet found")
                Note("Install a Mobile Wallet Adapter wallet or open a squadron without one.")
                OsButton("Check again", reload, Modifier.testTag("s01-reload"), wide = true)
            }
            else -> for ((index, wallet) in WalletPicker.order(wallets).withIndex()) {
                if (index > 0) HorizontalDivider()
                if (phone && wallet.isSeedVaultWallet) SeekerMark()
                val label = readableLabel(wallet.label, 60).ifEmpty { wallet.packageName }
                Text(label, style = MaterialTheme.typography.titleMedium)
                Note(wallet.packageName)
                val lookalike = !wallet.isSeedVaultWallet && label.equals(WalletApp.SEED_VAULT_WALLET, ignoreCase = true)
                if (lookalike) Note("This app uses the same name as Seed Vault Wallet. Check the package before connecting.")
                OsButton(
                    "Connect",
                    { choose(wallet) },
                    Modifier.testTag("s01-wallet-${wallet.packageName}").semantics {
                        contentDescription = "Connect to $label, ${wallet.packageName}"
                    },
                    tone = if (index == 0 && !lookalike) ButtonTone.Pass else ButtonTone.Secondary,
                    wide = true,
                )
            }
        }
    }
}

internal fun connectProblem(outcome: ConnectOutcome): String = when (outcome) {
    ConnectOutcome.NoWallet -> "Wallet unavailable. Open it once and try again."
    ConnectOutcome.Declined -> "Connection cancelled. No transaction was requested."
    ConnectOutcome.TimedOut -> "The wallet didn’t respond in time. Try again."
    ConnectOutcome.Busy -> "Another wallet request is in progress."
    is ConnectOutcome.Failed -> "Couldn’t connect. Unlock your wallet and try again."
    is ConnectOutcome.Connected -> error("A successful connection has no error")
}

@Composable
private fun VerifyKey(connection: Authorization, bridge: WalletBridge) {
    val scope = rememberCoroutineScope()
    var check by remember { mutableStateOf<KeyCheck?>(null) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<Boolean?>(null) }
    val review = check
    if (review == null) {
        when (result) {
            true -> Note("Signature verified on this phone. This wallet controls the key above.")
            false -> Note("Key not verified. Try again with the same wallet and account.")
            null -> Note("Check you can sign with this key before sharing it with your team.")
        }
        OsButton("Verify my key", {
            check = KeyCheck.prepare(connection)
            result = null
        }, wide = true)
    } else {
        Note("Review this one-time message")
        Text(review.message, style = MaterialTheme.typography.bodySmall)
        OsButton(if (busy) "Waiting for wallet…" else "Sign message", {
            if (!busy) {
                busy = true
                scope.launch {
                    try {
                        review.verifyOnPhone(bridge) { AppLock.Main.state.value != LockState.Locked }
                        result = true
                    } catch (cancelled: kotlinx.coroutines.CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        result = false
                    } finally {
                        check = null
                        busy = false
                    }
                }
            }
        }, enabled = !busy, wide = true)
        if (!busy) TextButton(onClick = { check = null }) { Text("Cancel") }
    }
}
