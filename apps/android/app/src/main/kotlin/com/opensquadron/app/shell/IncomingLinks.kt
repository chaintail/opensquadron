package com.opensquadron.app.shell

import android.content.Context
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.core.util.Consumer
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.PendingLinkStore
import com.opensquadron.app.push.PushIntents
import com.opensquadron.app.shell.theme.OsSpacing

private const val BAD_LINK = "com.opensquadron.app.BAD_LINK"
private const val MEMBER_TAP = "com.opensquadron.app.MEMBER_TAP"

/** Retain a normal launcher's component and categories for activity lifecycle matching.
 * cloneFilter discards extras, ClipData and grants. A replayed URL never qualifies. */
internal fun launcherIntent(raw: Intent?): Intent =
    if (raw != null && raw.data == null && (raw.action == null || raw.action == Intent.ACTION_MAIN)) raw.cloneFilter()
    else Intent()

/** Never let Navigation interpret arbitrary intents, including explicit graph IDs in extras.
 * Member notifications stay on their separate authenticated path, even with injected URL data. */
internal fun navigationIntent(context: Context, raw: Intent?): Intent {
    if (raw == null || AppLinks.fromHistory(raw.flags)) return launcherIntent(raw)
    val safe = runCatching { PushIntents.forActivity(context, raw) }.getOrNull()
    return when {
        safe?.action == Intent.ACTION_VIEW -> safe
        safe != null -> Intent(MEMBER_TAP)
        raw.action == Intent.ACTION_VIEW -> Intent(BAD_LINK)
        else -> launcherIntent(raw)
    }
}

/** Only a validated public route and its original age survive rotation while waiting for unlock. */
private class Inbox(saved: String? = null) {
    private val memory = InMemoryLinkStore().apply {
        if (saved != null) putString(PendingLinkStore.KEY, saved)
    }
    val links = PendingLinkStore(memory)

    companion object {
        val saver = Saver<Inbox, String>(
            save = { it.memory.getString(PendingLinkStore.KEY) },
            restore = { Inbox(it) },
        )
    }
}

@Composable
internal fun IncomingLinks(webHost: String, features: List<Feature>, nav: ShellNavigator) {
    val activity = LocalActivity.current as? ComponentActivity ?: return
    val inbox = rememberSaveable(webHost, saver = Inbox.saver) { Inbox() }
    val waiting by inbox.links.pending.collectAsState()
    val lock by AppLock.Main.state.collectAsState()
    var resumed by remember(activity) { mutableStateOf(false) }
    var problem by remember { mutableStateOf(false) }

    DisposableEffect(activity, inbox) {
        val hosts = AppLinks.defaultHosts(webHost)
        val receive = Consumer<Intent> { intent ->
            when (intent.action) {
                Intent.ACTION_VIEW -> {
                    problem = inbox.links.receive(intent, hosts) == null
                    if (problem) inbox.links.clear()
                }
                MEMBER_TAP, BAD_LINK -> {
                    inbox.links.clear()
                    problem = intent.action == BAD_LINK
                }
            }
        }
        activity.intent?.let { receive.accept(it) }
        activity.addOnNewIntentListener(receive)
        val observer = LifecycleEventObserver { _, _ ->
            resumed = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        }
        activity.lifecycle.addObserver(observer)
        onDispose {
            activity.removeOnNewIntentListener(receive)
            activity.lifecycle.removeObserver(observer)
        }
    }

    LaunchedEffect(waiting, resumed, lock) {
        if (waiting == null || !resumed || AppLock.Main.state.value == LockState.Locked) return@LaunchedEffect
        val link = inbox.links.consume()?.link ?: return@LaunchedEffect
        problem = !AppLinks.navigate(link, features, nav)
    }

    if (problem && lock != LockState.Locked) {
        Surface(color = MaterialTheme.colorScheme.errorContainer, modifier = Modifier.fillMaxWidth()
            .testTag("shell-bad-link").semantics { liveRegion = LiveRegionMode.Polite }) {
            Row(Modifier.padding(horizontal = OsSpacing.md), verticalAlignment = Alignment.CenterVertically) {
                Text("Can’t open this link. Check the address and proposal number.", Modifier.weight(1f))
                TextButton(onClick = { problem = false }) { Text("Dismiss") }
            }
        }
    }
}
