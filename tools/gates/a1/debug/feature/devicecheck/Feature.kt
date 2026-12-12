package com.opensquadron.app.feature.devicecheck

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.seeker.installedWallets
import com.opensquadron.app.feature.seeker.rememberWalletList
import com.opensquadron.app.feature.seeker.seekerPhone
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.LocalReceipt
import com.opensquadron.app.wallet.LocalSignIn
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Discovered only by the debug registry. No deep link, launcher activity or incoming payload. */
internal object DeviceCheckFeature : Feature {
    override val route = "devicecheck"
    override val title = "Device checks"
    override val placement = Placement.Menu
    override val order = 980
    override val screenId = "ga1"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val context = LocalContext.current
        val app = context.applicationContext
        val activity = LocalActivity.current as? ComponentActivity
        val scope = rememberCoroutineScope()
        val lock by AppLock.Main.state.collectAsState()
        val wallet = remember(app) {
            WalletBridge(MwaWalletTransport.Main, TransactionVerifier { _, _, _ ->
                VerifierVerdict.Refuse("malformed", "Device checks cannot make transactions.")
            }, PreferencesAuthorizationStore(app), trips = AppLock.Main)
        }
        var refresh by remember { mutableStateOf(0) }
        val list = rememberWalletList(refresh)
        var status by remember { mutableStateOf(PhoneStatus(Push.Unchecked, Links.Unknown)) }
        val grant = wallet.authorization
        val access = eligibility(seekerPhone(), list, lock, grant)
        val rehearsal = remember(wallet) {
            Rehearsal(wallet, {
                val current = installedWallets(app)
                eligibility(seekerPhone(), current, AppLock.Main.state.value, wallet.authorization) == Eligibility.Ready
            })
        }
        val request = rehearsal.review
        val result = rehearsal.receipt
        var items by remember(grant?.walletPackage, grant?.account) { mutableStateOf(emptyMap<Check, Observation>()) }
        var selected by remember(grant?.walletPackage, grant?.account) { mutableStateOf<Check?>(null) }
        var exporting by remember(grant?.walletPackage, grant?.account) { mutableStateOf(false) }
        var includeLinks by remember(grant?.walletPackage, grant?.account) { mutableStateOf(false) }
        var shareProblem by remember { mutableStateOf(false) }
        var remaining by remember(request) { mutableStateOf(0L) }
        fun reset() {
            rehearsal.clear()
            selected = null
            items = emptyMap()
            exporting = false
            includeLinks = false
            shareProblem = false
        }
        DisposableEffect(activity) {
            val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) refresh++ }
            activity?.lifecycle?.addObserver(observer)
            onDispose {
                activity?.lifecycle?.removeObserver(observer)
                rehearsal.clear()
            }
        }
        LaunchedEffect(refresh) {
            status = withContext(Dispatchers.IO) { phoneStatus(app) }
        }
        LaunchedEffect(access, grant, result, request) {
            if (access != Eligibility.Ready || result?.unchanged(grant) == false ||
                !rehearsal.busy && request?.unchanged(grant) == false
            ) reset()
        }
        LaunchedEffect(request) {
            if (request == null) return@LaunchedEffect
            while (rehearsal.review === request) {
                remaining = rehearsal.tick()
                if (remaining == 0L) break
                delay(minOf(remaining, 1_000L))
            }
        }
        val cancel = { rehearsal.clear("Local check cancelled. No result was kept.") }
        BackHandler(enabled = request != null || exporting || selected != null) {
            when {
                request != null -> cancel()
                exporting -> { exporting = false; includeLinks = false }
                else -> selected = null
            }
        }
        val item = selected
        val ready = access == Eligibility.Ready && grant != null
        val shown = result?.takeIf { ready && it.unchanged(grant) }
        key(request, exporting, item) {
            Page {
                if (ready && request != null) {
                    Review(request, remaining, rehearsal.busy, cancel) {
                        if (activity?.lifecycle?.currentState == Lifecycle.State.RESUMED) {
                            scope.launch { rehearsal.confirm(request) }
                        }
                    }
                } else if (ready && item != null) {
                    EditObservation(item, status, items, { record ->
                        items = if (record != null) items + (item to record) else items - item
                        selected = null
                    }, { selected = null })
                } else if (ready && exporting) {
                    val summary = report(access, status, shown, items, includeLinks)
                    Panel(Modifier.testTag("a1-preview")) {
                        Heading("Review report")
                        Note("Only this text goes to the Android share sheet. Public links can reveal accounts and transaction history.")
                        Text(summary, style = MaterialTheme.typography.bodySmall)
                        if (items.values.any { it.refs.isNotEmpty() }) {
                            TextButton(onClick = { includeLinks = !includeLinks }) {
                                Text(if (includeLinks) "Omit public links" else "Include public links")
                            }
                        }
                        if (shareProblem) Message("Couldn’t open the share sheet.")
                        OsButton("Open share sheet", {
                            if (AppLock.Main.state.value != LockState.Unlocked || wallet.authorization != grant ||
                                activity?.lifecycle?.currentState != Lifecycle.State.RESUMED
                            ) reset() else try {
                                context.startActivity(Intent.createChooser(exportIntent(summary), "Share device checks"))
                            } catch (_: RuntimeException) {
                                shareProblem = true
                            }
                        }, Modifier.testTag("a1-share"), wide = true)
                        TextButton(onClick = { exporting = false; includeLinks = false }) { Text("Back without sharing") }
                    }
                } else {
                    DeviceCard(access, grant, shown, rehearsal.problem, { refresh++ }, {
                        nav.open(if (access == Eligibility.Locked) SettingsFeature.route else ConnectFeature.route)
                    }, { if (ready && grant != null) rehearsal.start(grant) })
                    Panel {
                        Heading("On this phone")
                        Text("e · ${status.push.label}")
                        Text("g · ${status.links.label}")
                        Note("These are Android settings. Push delivery and opening ${BuildConfig.WEB_HOST} need separate checks.")
                    }
                    if (ready) {
                        ManualChecks(items) { selected = it }
                        Note("Results stay in memory until you leave, lock the app or clear this check.")
                        OsButton("Review report", { exporting = true; shareProblem = false }, Modifier.testTag("a1-export"),
                            wide = true, tone = ButtonTone.Secondary)
                        TextButton(onClick = { reset() }) { Text("Clear all results") }
                    }
                }
            }
        }
    }
}

internal fun exportIntent(summary: String): Intent = Intent(Intent.ACTION_SEND).apply {
    type = "text/plain"
    putExtra(Intent.EXTRA_TEXT, summary)
}

@Composable
internal fun DeviceCard(
    state: Eligibility,
    connection: Authorization?,
    receipt: LocalReceipt?,
    problem: String?,
    refresh: () -> Unit,
    open: () -> Unit,
    review: () -> Unit,
) {
    Panel(Modifier.testTag("a1-phone")) {
        ToneTag(TagTone.Machine, "Debug build · G-A1", glyph = null)
        Heading("Seeker wallet check")
        Note(state.detail, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        if (state == Eligibility.Ready && connection != null) {
            Text("Seed Vault Wallet")
            KeyText(connection.account.address, full = true)
            val current = receipt?.takeIf { it.unchanged(connection) }
            if (current != null) {
                Message("Local signature verified. No transaction was requested.", problem = false)
                Text("f · ${support(current.capabilities)}")
                Note(formats(current.capabilities))
            } else {
                Text("Last connection · ${support(connection.capabilities)}")
                Note("Review a one-time message to recheck support. Its signature is verified here and never sent to a server.")
            }
            if (problem != null) Message(problem)
            OsButton("Review local sign-in", review, Modifier.testTag("a1-review"), wide = true)
            TextButton(onClick = open) { Text("Open Wallet page") }
        } else if (state == Eligibility.Locked || state == Eligibility.Connect || state == Eligibility.Missing) {
            OsButton(if (state == Eligibility.Locked) "Open Settings" else "Open Wallet page", open,
                Modifier.testTag("a1-setup"), wide = true)
        }
        if (state != Eligibility.Reading) TextButton(onClick = refresh) { Text("Check phone again") }
    }
}

@Composable
internal fun Review(check: LocalSignIn, remaining: Long, busy: Boolean, cancel: () -> Unit, confirm: () -> Unit) {
    Panel(Modifier.testTag("a1-challenge")) {
        Heading("Review local sign-in")
        Note("Match every line in Seed Vault Wallet. Decline any transaction or different message.")
        Text(check.message, Modifier.testTag("a1-message"), style = MaterialTheme.typography.bodyMedium)
        Note("Expires in ${(remaining + 999) / 1_000} seconds")
        if (busy) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
            Note("Waiting for Seed Vault Wallet…", Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        } else {
            HoldToConfirm(HoldVerb.SignIn, "for this local check", confirm, Modifier.testTag("a1-hold"),
                long = true, enabled = remaining > 0)
        }
        TextButton(onClick = cancel, modifier = Modifier.testTag("a1-cancel")) { Text("Cancel check") }
    }
}
