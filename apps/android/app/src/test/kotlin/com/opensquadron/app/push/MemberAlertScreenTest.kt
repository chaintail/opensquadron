package com.opensquadron.app.push

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.feature.notifications.MemberAlertControls
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w320dp-h640dp-xhdpi")
class MemberAlertScreenTest {
    @get:Rule val compose = createComposeRule()
    private val app get() = RuntimeEnvironment.getApplication()
    private val rig = AlertRig()

    private fun display(allowed: Boolean = true, ask: () -> Unit = {}) {
        runBlocking { rig.alerts.resume() }
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    Page { MemberAlertControls(rig.scope, rig.alerts, true, allowed, ask) }
                }
            }
        }
    }

    @Test fun explicitReviewHoldChangesEventsAndStoppingMutesThem() {
        display()
        compose.onNodeWithTag("s26-member-proposal.approved").performScrollTo().performClick()
        compose.onNodeWithTag("s26-review").performScrollTo().performClick()
        compose.onNodeWithTag("s26-proof").assertExists()
        compose.onNodeWithText(rig.owner.value, substring = true).assertExists()
        val hold = compose.onNodeWithTag("s26-member-sign")
        hold.performScrollTo().assertIsEnabled().performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(0, rig.requests)
        assertEquals(0, rig.reads)
        hold.performSemanticsAction(SemanticsActions.OnLongClick)
        compose.waitForIdle()
        assertEquals(1, rig.requests)
        assertEquals(4, rig.read(rig.scope).desired.size)
        compose.onNodeWithTag("s26-stop-member").performScrollTo().performClick()
        compose.waitForIdle()
        assertNull(rig.alerts.recipient())
        assertEquals(1, rig.removed.size)
    }

    @Test fun blockedPermissionNeedsAUserActionAndDoesNotAuthorizeRegistration() {
        var asked = 0
        display(allowed = false) { asked++ }
        compose.onNodeWithTag("s26-review").assertDoesNotExist()
        compose.onNodeWithTag("s26-member-sign").assertDoesNotExist()
        assertEquals(0, asked)
        compose.onNodeWithTag("s26-allow-member").performClick()
        assertEquals(1, asked)
        assertEquals(0, rig.requests)
        assertEquals(0, rig.reads)
    }

    @Test fun remoteTapCannotInjectAUriOrReplayFromHistory() {
        val message = rig.tap("18446744073709551615").message
        val intent = PushIntents.memberIntent(app, rig.owner, message)
        assertNull(intent.data)
        assertNull(PushIntents.normalizeForNavigation(intent))
        val safe = assertNotNull(PushIntents.forActivity(app, intent))
        assertNull(safe.data)
        assertNull(safe.extras)
        val pending = assertNotNull(PushIntents.taps.value)
        assertEquals(message.link, pending.message.link)
        assertTrue(PushIntents.consume(pending))
        assertFalse(PushIntents.consume(pending))
        assertNull(PushIntents.parseMember(Intent(intent).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)))
        val injected = Intent(intent).setData(Uri.parse(message.link.appUri))
        assertNull(PushIntents.forActivity(app, injected)?.data)
        assertNull(PushIntents.taps.value)
        assertNull(PushIntents.parseMember(Intent(intent).putExtra("index", "3.0")))
        assertNull(PushIntents.parseMember(Intent(intent).putExtra("google.message_id", "provider")))
        val local = PushIntents.openIntent(app, message)
        assertEquals(message.link.appUri, PushIntents.forActivity(app, local)?.dataString)
    }

    @Test fun coldJournalSurvivesRestartAndDoesNotContainDeviceToken() {
        val target = digest(rig.token)
        val expected = AlertRegistration(requireNotNull(rig.project), rig.choices,
            mapOf(target to AlertTarget(null, rig.choices)))
        DeviceJournal(app).write(rig.scope, expected)
        val cold = DeviceJournal(app)
        assertEquals(expected, cold.read(rig.scope))
        assertEquals(AlertRegistration(), cold.read(rig.scope.copy(member = rig.multisig)))
        val files = app.noBackupFilesDir.listFiles().orEmpty().filter { it.name.startsWith("alerts-") }
        assertTrue(files.isNotEmpty())
        assertTrue(files.none { it.readText().contains(rig.token) })
    }

    @Test fun foregroundPolicySuppressesDuplicateAndPassiveUpdates() {
        val notifications = PushNotifier(app)
        val proposal = rig.tap("23").message
        val passive = proposal.copy(payload = proposal.payload.copy(type = opensquadron.chaincore.model.PushType.V_proposal_approved))
        assertTrue(notifications.shouldShow(proposal, true))
        assertFalse(notifications.shouldShow(proposal, true, proposal.link))
        assertFalse(notifications.shouldShow(passive, true))
        assertTrue(notifications.shouldShow(passive, false))
        assertEquals("EVENT_DISABLED", notifications.refusal(proposal, PushRecipient(rig.owner, setOf(rig.multisig), emptySet())))
    }
}
