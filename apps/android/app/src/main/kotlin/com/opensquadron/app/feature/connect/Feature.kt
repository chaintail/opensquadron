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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.notifications.LocalAlerts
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
import com.opensquadron.app.wallet.ConnectOutcome
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.WalletApp
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletPicker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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
        var wallets by remember(reload) { mutableStateOf<List<WalletApp>?>(null) }
        var problem by remember { mutableStateOf<String?>(null) }
        var pending by remember { mutableStateOf<WalletApp?>(null) }
        val scope = rememberCoroutineScope()
        LaunchedEffect(reload) {
            wallets = withContext(Dispatchers.IO) {
                try { WalletPicker.installed(app.packageManager) } catch (_: RuntimeException) { emptyList() }
            }
        }
        if (watching || finding) {
            OpenSquadron(session, nav, searchFirst = finding) { watching = false; finding = false }
            return
        }
        BackHandler(enabled = switching || confirm) { switching = false; confirm = false; problem = null }
        Page {
            if (session.member == null || switching) {
                Heading(if (switching) "Switch wallet" else "Connect a wallet")
                Note("Your wallet keeps your key. Connecting won’t approve a transaction.")
                WalletChoices(wallets, pending, reload = { reload++ }) { wallet ->
                    if (pending != null) return@WalletChoices
                    problem = null
                    pending = wallet
                    scope.launch {
                        try {
                            when (val outcome = bridge.connect(wallet)) {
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
                        }
                    }
                }
                problem?.let { Message(it) }
                if (switching) {
                    TextButton(onClick = { switching = false; problem = null }, enabled = pending == null) {
                        Text("Keep current wallet")
                    }
                }
            } else {
                Panel(Modifier.testTag("s01-key")) {
                    ToneTag(TagTone.Pass, "Connected")
                    Heading("Your key")
                    KeyText(session.member.value, full = true)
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
                }
            }
            if (pending == null && !switching && !confirm) {
                OsButton("Watch an address", { watching = true }, Modifier.testTag("s01-watch"), wide = true)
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
    choose: (WalletApp) -> Unit,
) {
    Panel {
        when {
            wallets == null -> Note("Looking for wallets…")
            wallets.isEmpty() -> {
                Text("No compatible wallet found")
                Note("Install a Mobile Wallet Adapter wallet or open a squadron without one.")
                OsButton("Check again", reload, Modifier.testTag("s01-reload"), wide = true)
            }
            else -> for ((index, wallet) in WalletPicker.order(wallets).withIndex()) {
                if (index > 0) HorizontalDivider()
                if (wallet.isSeedVaultWallet) ToneTag(TagTone.You, "Seeker")
                val active = wallet.packageName == pending?.packageName
                val label = readableLabel(wallet.label, 60).ifEmpty { wallet.packageName }
                Text(label, style = MaterialTheme.typography.titleMedium)
                Note(wallet.packageName)
                OsButton(
                    if (active) "Connecting…" else "Connect",
                    { choose(wallet) },
                    Modifier.testTag("s01-wallet-${wallet.packageName}").semantics {
                        contentDescription = "Connect to $label, ${wallet.packageName}"
                    },
                    tone = if (index == 0) ButtonTone.Pass else ButtonTone.Secondary,
                    wide = true,
                    enabled = pending == null,
                )
                if (active) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note("Confirm in $label.")
                }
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
