package com.opensquadron.app.feature.notifications

import android.Manifest
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronSession
import com.opensquadron.app.push.AlertFailure
import com.opensquadron.app.push.AlertReview
import com.opensquadron.app.push.AlertScope
import com.opensquadron.app.push.CUT1_PUSH_EVENTS
import com.opensquadron.app.push.MemberAlerts
import com.opensquadron.app.push.PushRegistrar
import com.opensquadron.app.push.alertScope
import com.opensquadron.app.push.wireName
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import opensquadron.chaincore.model.PushType

private val PushType.label get() = when (this) {
    PushType.V_proposal_new -> "New proposal"
    PushType.V_proposal_approved -> "Member approval"
    PushType.V_proposal_unlocked -> "Ready to execute"
    PushType.V_proposal_executed -> "Executed proposal"
    PushType.V_position_health -> "Position health"
    PushType.V_agent_proposal -> "Agent proposal"
    PushType.V_policy_breach -> "Policy breach"
    PushType.V_audit_verdict -> "Audit verdict"
}

@Composable
internal fun MemberAlertPanel(session: SquadronSession, allowed: Boolean, refreshPermission: () -> Unit) {
    val context = LocalContext.current
    val alerts = remember(context) { MemberAlerts.get(context) }
    val scope = session.alertScope()
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        refreshPermission()
    }
    Panel(Modifier.testTag("s26-member")) {
        Heading("Member alerts")
        when {
            !alerts.trusted -> Note("This build has no verified alert server. On-device checks are still available.")
            session.member == null -> Note("Connect a wallet to manage alerts for a squadron.")
            scope == null -> Note("Open a saved squadron to manage member alerts.")
            else -> key(scope) {
                Text(session.current?.title.orEmpty(), style = MaterialTheme.typography.titleMedium)
                Note(scope.multisig.value)
                MemberAlertControls(scope, alerts.registrar, alerts.available, allowed) {
                    request.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
        }
    }
}

@Composable
internal fun MemberAlertControls(
    scope: AlertScope,
    registrar: PushRegistrar,
    available: Boolean,
    allowed: Boolean,
    requestPermission: () -> Unit,
) {
    val state by registrar.state.collectAsState()
    val work = rememberCoroutineScope()
    if (state.scope != scope || state.busy) {
        LinearProgressIndicator(Modifier.fillMaxWidth())
        Note(if (state.busy) "Checking the member and device…" else "Loading this phone’s preferences…")
        return
    }
    val record = state.registration
    var events by remember(scope, record.desired) { mutableStateOf(record.desired.ifEmpty { CUT1_PUSH_EVENTS.toSet() }) }
    var review by remember(scope) { mutableStateOf<AlertReview?>(null) }
    var changed by remember(scope) { mutableStateOf(false) }
    fun prepare(selection: Set<PushType>) {
        review = runCatching { registrar.review(scope, selection) }.getOrNull()
        changed = review == null
    }
    val pending = review
    if (pending != null) {
        key(pending) {
            SignInReview(pending, cancel = { review = null }) {
                review = null
                work.launch { registrar.confirm(pending) }
            }
        }
        return
    }
    if (state.problem == AlertFailure.Local) {
        Message(AlertFailure.Local.description)
        OsButton("Retry", { work.launch { registrar.resume() } }, wide = true)
        return
    }
    val enrolled = record.desired.isNotEmpty()
    when {
        record.removing -> Note("Muted on this phone. Server removal is pending. Sign in with the original wallet to finish.")
        !available -> Note("Firebase delivery is unavailable in this build.")
        !allowed -> Note("Allow notifications for this app in Android settings to receive member alerts.")
        state.confirmed -> Message("Registered for ${record.desired.size} event types.", problem = false)
        enrolled -> Note("Registration needs confirmation. Review your choices and sign in again.")
        else -> Note("Receive updates while the app is closed. Notifications hide amounts, addresses and proposal details.")
    }
    if (changed) Message(AlertFailure.Interrupted.description)
    state.problem?.takeUnless { it == AlertFailure.Permission || (record.removing && it == AlertFailure.Expired) }
        ?.let { Message(it.description) }
    if (record.removing) {
        OsButton("Review removal", { prepare(emptySet()) }, Modifier.testTag("s26-revoke"), wide = true)
    } else {
        if (available && allowed) {
            HorizontalDivider()
            for (event in PushType.entries) {
                Toggle(event.label, "s26-member-${event.wireName()}", event in events) { on ->
                    events = if (on) events + event else events - event
                }
            }
            if (events.isEmpty()) Note("Choose at least one event to register.")
            OsButton(
                if (enrolled) "Review changes" else "Review member alerts",
                { prepare(events) }, Modifier.testTag("s26-review"), tone = ButtonTone.Primary,
                wide = true, enabled = events.isNotEmpty(),
            )
        } else if (available && Build.VERSION.SDK_INT >= 33) {
            OsButton("Allow notifications", requestPermission, Modifier.testTag("s26-allow-member"), wide = true)
        }
        if (enrolled) {
            Note("Stop before disconnecting. If removal is pending, reconnect this wallet to finish.")
            OsButton("Stop member alerts", { work.launch { registrar.stop(scope) } },
                Modifier.testTag("s26-stop-member"), wide = true)
        }
    }
}

@Composable
private fun SignInReview(review: AlertReview, cancel: () -> Unit, confirm: () -> Unit) {
    val removing = review.events.isEmpty()
    var fresh by remember(review) { mutableStateOf(review.proof.fresh(System.currentTimeMillis())) }
    LaunchedEffect(review) {
        delay((review.proof.issuedAt + 300_000L - System.currentTimeMillis()).coerceAtLeast(0L))
        fresh = false
    }
    BackHandler(onBack = cancel)
    Heading(if (removing) "Remove this phone" else "Confirm member alerts")
    if (removing) {
        Note("Remove this wallet’s registration for this squadron, including any older device addresses.")
    } else {
        Text(review.events.joinToString(" • ") { it.label }, style = MaterialTheme.typography.bodyMedium)
        Note("OpenSquadron will receive this phone’s Firebase token and your event choices. Firebase handles the event type, squadron address and optional proposal number.")
    }
    Note("Sign this exact message to start a session of up to 10 minutes. There’s no transaction or fee.")
    HorizontalDivider()
    SelectionContainer {
        Text(review.proof.message, Modifier.testTag("s26-proof"), style = MaterialTheme.typography.bodySmall)
    }
    if (!fresh) Message("This sign-in request expired. Go back to review a new one.")
    HoldToConfirm(
        HoldVerb.SignIn, if (removing) "to finish removal" else "for member alerts", confirm,
        Modifier.fillMaxWidth().testTag("s26-member-sign"), enabled = fresh,
    )
    OsButton("Back to choices", cancel, wide = true)
}
