package com.opensquadron.app.auth

import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.launch
import com.opensquadron.app.shell.theme.Mark
import com.opensquadron.app.shell.theme.OsTheme
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsType

private const val UNLOCK_TITLE = "Unlock OpenSquadron"
private const val UNLOCK_SUBTITLE = "Confirm it is you to see your squadrons"

/**
 * Wraps the app's content in the app lock. While [lock] is locked the content stays composed (so
 * navigation keeps its place) but is covered, takes no touches and is hidden from accessibility;
 * the lock screen asks for a fingerprint or the screen lock when the app comes to the front and
 * when the person taps Unlock.
 */
@Composable
fun AppLockGate(
    lock: AppLock = AppLock.Main,
    presenceCheck: PresenceCheck? = null,
    content: @Composable () -> Unit,
) {
    val activity = LocalActivity.current as? ComponentActivity
    val presence: PresenceCheck? = presenceCheck ?: remember(activity) { activity?.let { PlatformPresence(it) } }
    val state by lock.state.collectAsState()
    val scope = rememberCoroutineScope()
    var asking by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }

    val ask: () -> Unit = remember(presence, lock, scope) {
        {
            val check = presence
            if (check == null) {
                problem = "The lock needs the app's window; reopen OpenSquadron."
            } else if (!asking && lock.state.value == LockState.Locked) {
                asking = true
                scope.launch {
                    val result = try {
                        check.confirm(UNLOCK_TITLE, UNLOCK_SUBTITLE)
                    } finally {
                        asking = false
                    }
                    when (result) {
                        PresenceResult.Confirmed -> {
                            problem = null
                            lock.unlocked()
                        }
                        PresenceResult.NoScreenLock -> {
                            problem = null
                            lock.noScreenLock()
                        }
                        PresenceResult.Cancelled -> Unit
                        is PresenceResult.Failed -> problem = result.message
                    }
                }
            }
        }
    }

    DisposableEffect(activity, lock, ask) {
        val lifecycle = activity?.lifecycle
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> lock.onBackground()
                Lifecycle.Event.ON_START -> lock.onForeground()
                Lifecycle.Event.ON_RESUME -> ask()
                else -> Unit
            }
        }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }

    val locked = state == LockState.Locked
    Box(Modifier.fillMaxSize()) {
        Box(if (locked) Modifier.fillMaxSize().clearAndSetSemantics { } else Modifier.fillMaxSize()) {
            content()
        }
        if (locked) LockScreen(problem = problem, onUnlock = ask)
    }
}

@Composable
private fun LockScreen(problem: String?, onUnlock: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(OsColor.Surface.base)
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) awaitPointerEvent().changes.forEach { it.consume() }
                }
            }
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .padding(horizontal = OsLayout.gutterPhone)
            .testTag("app-lock"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Mark(Modifier.size(OsSpace.step8))
        Spacer(Modifier.height(OsSpace.step5))
        Text(
            text = "OpenSquadron is locked",
            style = OsTheme.text(OsType.title),
            color = OsColor.Text.primary,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(OsSpace.step2))
        Text(
            text = "Confirm with your fingerprint or screen lock to see your squadrons.",
            style = OsTheme.text(OsType.body),
            color = OsColor.Text.secondary,
            textAlign = TextAlign.Center,
            modifier = Modifier.widthIn(max = OsLayout.phoneWidth),
        )
        if (problem != null) {
            Spacer(Modifier.height(OsSpace.step3))
            Text(
                text = problem,
                style = OsTheme.text(OsType.body),
                color = OsColor.Stop.text,
                textAlign = TextAlign.Center,
                modifier = Modifier.widthIn(max = OsLayout.phoneWidth),
            )
        }
        Spacer(Modifier.height(OsSpace.step6))
        Button(
            onClick = onUnlock,
            modifier = Modifier.heightIn(min = OsLayout.touchTarget).testTag("app-lock-unlock"),
        ) {
            Text(text = "Unlock", style = OsTheme.text(OsType.button))
        }
    }
}
