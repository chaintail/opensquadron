package com.opensquadron.app.feature.notifications

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.OsButton

object NotificationsFeature : Feature {
    override val route = "notifications"
    override val title = "Notifications"
    override val placement = Placement.Pushed
    override val screenId = "s26"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val context = LocalContext.current
        val alerts = remember(context) { LocalAlerts(context.applicationContext) }
        val session = rememberSquadronSession()
        var allowed by remember { mutableStateOf(alerts.allowed) }
        var enabled by remember { mutableStateOf(alerts.enabled) }
        var events by remember { mutableStateOf(alerts.events) }
        var problem by remember { mutableStateOf<String?>(null) }
        var posted by remember { mutableStateOf(false) }
        fun update(on: Boolean) {
            alerts.enable(on)
            allowed = alerts.allowed
            enabled = alerts.enabled
            problem = if (on && !allowed) "Allow notifications in Android settings to receive alerts." else null
            posted = false
        }
        val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { update(true) }
        val system = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            allowed = alerts.allowed
            problem = null
            posted = false
        }
        Page {
            Panel {
                Toggle("This phone", "s26-local", enabled) { on ->
                    if (on && !allowed && Build.VERSION.SDK_INT >= 33) request.launch(Manifest.permission.POST_NOTIFICATIONS)
                    else update(on)
                }
                Note("Alerts compare proposals when you refresh saved squadrons. The first check sets a baseline. There are no background checks.")
                HorizontalDivider()
                NavRow("Android settings", if (allowed) "Allowed" else "Blocked", "s26-system") {
                    try {
                        system.launch(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                    } catch (_: RuntimeException) {
                        problem = "Open Android settings and select OpenSquadron under Notifications."
                    }
                }
            }
            if (enabled) {
                Panel {
                    Heading("Events")
                    for (event in AlertEvent.entries) {
                        Toggle(event.label, "s26-event-${event.tag}", event in events) {
                            alerts.set(event, it)
                            events = alerts.events
                        }
                    }
                    if (events.isEmpty()) Note("All events are muted.")
                }
                if (allowed && session.active != null) {
                    OsButton("Send test", {
                        posted = alerts.test(session.active)
                        problem = if (posted) null else "Android didn’t accept the test notification."
                    }, Modifier.testTag("s26-test"), wide = true)
                } else if (session.active == null) {
                    Note("Open a squadron to test alerts.")
                }
            }
            problem?.let { Message(it) }
            if (posted) Message("Test notification posted.", problem = false)
            MemberAlertPanel(session, allowed) { allowed = alerts.allowed }
        }
    }
}

@Composable
internal fun Toggle(label: String, tag: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget).testTag(tag)
            .toggleable(value = checked, role = Role.Switch, onValueChange = onChange),
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
        Switch(checked = checked, onCheckedChange = null)
    }
}
