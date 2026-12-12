package com.opensquadron.app.feature.settings

import android.content.Intent
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.notifications.NotificationsFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.portfolioServer
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.OsButton
import java.net.URI

object SettingsFeature : Feature {
    override val route = "settings"
    override val title = "Settings"
    override val placement = Placement.Menu
    override val order = 20
    override val screenId = "s02"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val session = rememberSquadronSession()
        val context = LocalContext.current
        val lock by AppLock.Main.state.collectAsState()
        val alerts = remember(context) { LocalAlerts(context.applicationContext) }
        var unavailable by remember { mutableStateOf(false) }
        Page {
            EndpointPanel(session.endpoints, onSave = session.directory::saveEndpoints)
            Panel {
                Heading("Network")
                Text("Wallet network · Solana mainnet")
                val server = portfolioServer?.let { URI(it).host }
                Note(if (server == null) "No portfolio server configured." else "Portfolio server · $server")
            }
            Panel {
                Heading("This device")
                NavRow("Wallet", session.member?.let { Fmt.shortKey(it.value) } ?: "Connect a wallet", "s02-wallet") {
                    nav.open(ConnectFeature.route)
                }
                HorizontalDivider()
                if (lock == LockState.NoScreenLock) {
                    NavRow("Set a screen lock", "App lock needs a device PIN or biometrics.", "s02-app-lock") {
                        try { context.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS)) }
                        catch (_: RuntimeException) { unavailable = true }
                    }
                    if (unavailable) Message("Open Security in Android settings to set a screen lock.")
                } else {
                    NavRow("Lock now", "Locks after a minute in the background.", "s02-app-lock") { AppLock.Main.lockNow() }
                }
                HorizontalDivider()
                val summary = when {
                    !alerts.allowed -> "Blocked by Android"
                    !alerts.enabled -> "Off"
                    alerts.events.isEmpty() -> "Events muted"
                    else -> "On refresh"
                }
                NavRow("Notifications", summary, "s02-notifications") { nav.open(NotificationsFeature.route) }
                Note("Appearance follows Android.")
            }
        }
    }
}

@Composable
internal fun EndpointPanel(
    current: EndpointPair,
    onSave: (ProbeResult) -> Unit,
    probe: suspend (EndpointPair) -> ProbeResult = { probeEndpoints(it) },
) {
    var editing by remember(current) { mutableStateOf(false) }
    var first by remember(current, editing) { mutableStateOf("") }
    var second by remember(current, editing) { mutableStateOf("") }
    val candidate = EndpointPair(first.trim().ifBlank { current.primary }, second.trim().ifBlank { current.secondary })
    var testing by remember(candidate, editing) { mutableStateOf(false) }
    var result by remember(candidate, editing) { mutableStateOf<ProbeResult?>(null) }
    val problem = remember(candidate) { candidate.problem() }
    BackHandler(enabled = editing) { editing = false }
    LaunchedEffect(testing, candidate, editing) {
        if (testing) {
            result = probe(candidate).takeIf { it.tested == candidate }
            testing = false
        }
    }
    Panel {
        Heading(if (editing) "Edit endpoints" else "RPC endpoints")
        Note(if (editing) "Paste new HTTPS URLs. Leave a field blank to keep the current provider."
            else "Two providers check the same account before you continue.")
        for ((index, url) in listOf(current.primary, current.secondary).withIndex()) {
            val name = "Endpoint ${index + 1}"
            val tag = "s02-rpc-${index + 1}"
            val latency = result?.elapsedMs?.getOrNull(index)?.let { "$it ms" }
            val host = URI(url).host
            if (editing) {
                val draft = if (index == 0) first else second
                val draftHost = runCatching { URI(draft.trim()).host }.getOrNull()
                val provider = if (draftHost != null) "New · $draftHost" else "Current · $host"
                OutlinedTextField(
                    value = draft,
                    onValueChange = { if (index == 0) first = it else second = it },
                    label = { Text(name) },
                    supportingText = { Text(listOfNotNull(provider, latency).joinToString(" · ")) },
                    modifier = Modifier.fillMaxWidth().testTag("s02-edit-url-${index + 1}"),
                    singleLine = true,
                    enabled = !testing,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                )
            } else {
                NavRow(name, listOfNotNull(host, latency).joinToString(" · "), tag) { editing = true }
            }
        }
        if (testing) LinearProgressIndicator(Modifier.fillMaxWidth())
        val tested = result
        if (problem != null) Message(problem)
        else if (tested != null && !testing) {
            Message(
                tested.error ?: "Both providers returned matching account data. First slot ${tested.slot}.",
                problem = !tested.passed,
                modifier = Modifier.testTag("s02-rpc-result"),
            )
        }
        OsButton(if (testing) "Testing…" else "Test endpoints", { testing = true }, Modifier.testTag("s02-rpc-test"),
            wide = true, enabled = !testing && problem == null)
        if (editing) {
            OsButton("Save", {
                if (tested != null && tested.passed && tested.tested == candidate) {
                    onSave(tested)
                    editing = false
                }
            }, Modifier.testTag("s02-edit-save"), tone = ButtonTone.Pass, wide = true,
                enabled = !testing && candidate != current && tested?.passed == true && tested.tested == candidate)
            TextButton(onClick = { editing = false }) { Text("Cancel") }
        }
    }
}
