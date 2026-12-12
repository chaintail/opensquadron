package com.opensquadron.app.feature.notifications

import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.push.MemberAlerts
import com.opensquadron.app.push.PushIntents
import com.opensquadron.app.push.alertScope

/** AppLockGate keeps covered content composed. Wait until unlocked and resumed to consume a tap. */
@Composable
internal fun MemberAlertLifecycle() {
    val activity = LocalActivity.current as? ComponentActivity ?: return
    val alerts = remember(activity) { MemberAlerts.get(activity) }
    val registrar = alerts.registrar
    val scope = rememberSquadronSession().alertScope()
    val lock by AppLock.Main.state.collectAsState()
    val tap by PushIntents.taps.collectAsState()
    val refresh by alerts.refresh.collectAsState()
    var resumed by remember(activity) { mutableStateOf(false) }
    DisposableEffect(activity) {
        val lifecycle = activity.lifecycle
        fun update() {
            resumed = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
            alerts.foreground = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        }
        val observer = LifecycleEventObserver { _, _ -> update() }
        lifecycle.addObserver(observer)
        update()
        onDispose {
            lifecycle.removeObserver(observer)
            alerts.foreground = false
        }
    }
    val ready = resumed && lock != LockState.Locked
    LaunchedEffect(scope, lock) {
        if (lock == LockState.Locked) registrar.invalidate()
    }
    LaunchedEffect(ready, scope, refresh, tap) {
        if (!ready) return@LaunchedEffect
        if (alerts.trusted) registrar.resume()
        val hint = tap ?: return@LaunchedEffect
        val link = registrar.destination(hint)
        if (AppLock.Main.state.value == LockState.Locked ||
            !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) || !PushIntents.consume(hint)
        ) return@LaunchedEffect
        if (link != null) {
            activity.startActivity(PushIntents.forLink(activity, link))
        } else {
            Toast.makeText(activity, "Couldn’t verify this update. Check the active member and squadron.", Toast.LENGTH_LONG).show()
        }
    }
}
