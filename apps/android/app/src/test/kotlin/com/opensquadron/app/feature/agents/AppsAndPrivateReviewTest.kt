package com.opensquadron.app.feature.agents

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.feature.dapps.*
import com.opensquadron.app.feature.intel.CheckFixtures
import com.opensquadron.app.feature.intel.IntelController
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.proposals.ReviewContent
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.holdLabels
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Same member and squadron throughout. No WebView, site, real member grant or live service. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class AppsAndPrivateReviewTest {
    @get:Rule val compose = createComposeRule()
    private val scope = CoroutineScope(Dispatchers.Unconfined)
    private val rig = AgentRig(scope)
    private val desk = rig.desk
    private val data = rig.data
    private val app = BrowserFixtures
    private val checks = CheckFixtures
    private val intel = IntelController(checks.stop)
    private var selected by mutableStateOf(app.vault)
    private var visit by mutableStateOf<BrowserVisit?>(null)
    private var privateArea by mutableStateOf(false)
    private var target by mutableStateOf<ProposalTarget?>(null)
    private val replies = mutableListOf<String>()

    @After fun finish() {
        desk.close()
        visit?.close()
        scope.cancel()
    }

    private fun selectSite(site: BrowserAddress, vault: BrowserVault) {
        val session = BrowserVisit(site, vault, data.member, { vault == selected && !privateArea }, { 100L })
        session.visible = true
        session.start(site.url)
        session.commit(site.url, site.url)
        visit = session
        session.receive(site.url, site.origin, true, app.connect) { replies.add(it) }
    }

    @Composable private fun Journey() {
        val session = visit
        val request = session?.pending
        when {
            target != null -> ReviewContent(checks.review, data.member, checks.now, false, {}, {},
                { error("Signatures are outside this review") }, intel)
            privateArea -> AgentView(desk, rig.now, {})
            session == null -> AppsLauncher(app.squad, selected, data.member, null, { selected = it },
                {}, {}, {}, open = ::selectSite)
            request != null -> Page {
                ConsentPanel(session, { session.reject(request, BrowserIssue.Denied) }, { session.consent(request) })
            }
            else -> Column {
                BrowserBar(session, {}, {}, {}) {
                    session.close()
                    privateArea = true
                    desk.refresh()
                }
            }
        }
    }

    private fun goToMemberPrompt() {
        assertEquals(data.squad, app.squad.multisig)
        compose.setContent {
            OsTheme(darkTheme = privateArea) { Surface(Modifier.fillMaxSize()) { Journey() } }
        }
        compose.onNodeWithTag("apps-vault-switch").performClick()
        compose.onNodeWithTag("apps-pick-1").performClick()
        compose.onNodeWithTag("apps-site-jup.ag").performScrollTo().performClick()
        val session = requireNotNull(visit)
        val request = requireNotNull(session.pending)
        assertEquals(1, session.vault.index)
        compose.onNodeWithText("Connect vault 1?").assertIsDisplayed()
        compose.onNodeWithText(data.member.value, substring = true).assertDoesNotExist()
        assertTrue(replies.isEmpty())
        compose.onNodeWithTag("apps-consent").performScrollTo().performClick()
        val grant = Json.parseToJsonElement(replies.single()).jsonObject.getValue("payload").jsonObject
        assertEquals(setOf("address", "publicKey", "session"), grant.keys)
        assertEquals(selected.address.value, grant.getValue("address").jsonPrimitive.content)
        assertFalse(data.member.value in replies.single())
        compose.onNodeWithTag("apps-disconnect").performClick()
        compose.onNodeWithTag("agent-overview").assertIsDisplayed()
        assertFalse(session.connected)
        assertFalse(session.valid(request))
        session.consent(request)
        assertEquals(1, replies.size)
        compose.onNodeWithText("Review member sign-in").performScrollTo().performClick()
        compose.onNodeWithTag("member-review").assertIsDisplayed()
        assertTrue(rig.calls.none { it == "wallet" || it == "history" || it == "exchange" })
        val label = holdLabels(HoldVerb.SignIn, "to review agent activity").accessible
        compose.onNodeWithContentDescription(label).performScrollTo()
            .performSemanticsAction(SemanticsActions.OnLongClick)
        compose.waitForIdle()
    }

    @Test fun vaultConsentEndsBeforePrivateRunsBriefingAndTheExactProposal() {
        goToMemberPrompt()
        compose.onNodeWithTag("agent-history").assertIsDisplayed()
        assertEquals(listOf("wallet", "exchange", "history"),
            rig.calls.filter { it == "wallet" || it == "exchange" || it == "history" })
        compose.onNodeWithText("Latest briefing").performScrollTo().performClick()
        compose.onNodeWithTag("s25").assertIsDisplayed()
        assertEquals(data.brief, desk.briefing)
        compose.onNodeWithText("Back").performClick()
        compose.onNodeWithText("Run history").performScrollTo().performClick()
        compose.onNodeWithText("Review run").performScrollTo().performClick()
        compose.onNodeWithTag("s24").assertIsDisplayed()
        compose.onNodeWithText("Creation verified").assertExists()
        assertEquals(data.run.chosen?.reason, desk.selected?.chosen?.reason)
        val expected = ProposalTarget(checks.view.multisig, checks.view.index)
        compose.onNodeWithText("Open proposal #${expected.index.value}").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(expected, rig.opened.single())
            assertEquals(2, rig.calls.count { it == "proof" })
            desk.close()
            target = rig.opened.single()
        }
        compose.onNodeWithTag("review-Approve").assertIsNotEnabled()
        compose.onNodeWithText("I read the warning above").performClick()
        compose.onNodeWithTag("review-Approve").assertIsEnabled()
        compose.runOnIdle { intel.refresh() }
        compose.onNodeWithTag("review-Approve").assertIsNotEnabled()
        assertFalse(desk.authenticated)
        assertTrue(desk.history.isEmpty())
        assertNull(desk.briefing)
        assertEquals(1, replies.size)
        assertFalse("pause" in rig.calls)
    }

    @Test fun lateSignInAfterMemberChangeCannotFetchPrivateDataOrReopenTheSite() {
        rig.afterWallet = { rig.live = false }
        goToMemberPrompt()
        assertEquals(1, rig.calls.count { it == "wallet" })
        assertTrue(rig.calls.none { it == "exchange" || it == "history" || it == "proof" })
        assertFalse(desk.authenticated)
        assertTrue(desk.history.isEmpty())
        assertFalse(requireNotNull(visit).connected)
        assertEquals(1, replies.size)
        compose.onNodeWithTag("agent-history").assertDoesNotExist()
    }
}
