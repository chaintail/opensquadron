package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.feature.sign.SignFlowAction
import com.opensquadron.app.shell.detailPanels
import com.opensquadron.app.shell.theme.OsTheme
import java.io.File
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import opensquadron.chaincore.model.*
import org.junit.AfterClass
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ProposalScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = ProposalFixtures

    @Test fun allEightReviewScreens() {
        assertEquals(8, f.rows.size)
        assertTrue(detailPanels<DetailPanelInput>().any { it.id == "venue" })
        var selected by mutableIntStateOf(0)
        compose.setContent {
            val view = f.rows[selected]
            key(view.index) {
                OsTheme(darkTheme = selected % 2 == 1) {
                    Surface(Modifier.fillMaxSize()) {
                        ReviewContent(
                            review = ProposalReview(f.snapshot(view), emptyList(), view.simulation),
                            member = f.voter, now = f.now, checking = false, refresh = {}, connect = {}, sign = {},
                        )
                    }
                }
            }
        }
        f.rows.forEachIndexed { i, view ->
            compose.runOnIdle { selected = i }
            compose.onNodeWithTag("review-squadron").assertIsDisplayed()
            capture("proposal-${view.index.value}")
            if (view.status in setOf(ProposalStatus.V_executed, ProposalStatus.V_cancelled, ProposalStatus.V_rejected)) {
                SignFlowAction.entries.forEach { action -> compose.onNodeWithTag("review-${action.name}").assertDoesNotExist() }
            }
        }
    }

    @Test fun twoWebTokenPaymentsShowOneTotalAndTwoActualDestinations() {
        val web = com.opensquadron.app.feature.sign.WebPayments("spl")
        val view = f.rows[5].copy(actions = web.actions, simulation = null)
        val queue = f.queue().copy(proposals = listOf(view))
        var opened by mutableStateOf(false)
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    if (opened) ReviewContent(ProposalReview(f.snapshot(view), web.instructions, null),
                        f.voter, f.now, false, {}, {}, {})
                    else ProposalList(queue, f.now, {}, {}, { opened = true })
                }
            }
        }
        compose.onNodeWithText("Send to 2 accounts", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("100.000001\u00A0USDC total", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("proposal-6").performClick()
        compose.onNodeWithText("100.000001\u00A0USDC").assertExists()
        compose.onNodeWithText("Account creation may require additional SOL for rent.").assertExists()
        val scroll = compose.onNodeWithTag("review-scroll")
        for (i in 1..2) {
            scroll.performScrollToNode(hasTestTag("payment-to-$i"))
            compose.onNodeWithTag("payment-to-$i").assertExists()
            compose.onNodeWithTag("payment-amount-$i").assertTextContains(
                if (i == 1) "2. Send 100 USDC" else "3. Send 0.000001 USDC")
        }
        assertEquals(2, compose.onAllNodesWithText("Destination token account").fetchSemanticsNodes().size)
    }

    @Test fun listToExactProposalAndHistory() {
        var opened: ProposalTarget? = null
        val queue = f.queue()
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    ProposalList(queue, f.now, {}, {}, { opened = it })
                }
            }
        }
        capture("needs-you")
        compose.onNodeWithTag("proposal-list").performScrollToNode(hasTestTag("proposal-6"))
        compose.onNodeWithTag("proposal-6").performClick()
        assertEquals(ProposalTarget(f.squad.multisig, U64("6")), opened)
        compose.onNodeWithTag("proposal-list").performScrollToIndex(0)
        compose.onNodeWithText("History 4").performClick()
        compose.onNodeWithTag("proposal-list").performScrollToNode(hasTestTag("proposal-4"))
        compose.onNodeWithTag("proposal-4").assertIsDisplayed()
        capture("history")
    }

    @Test
    @Config(qualifiers = "w320dp-h780dp-xhdpi")
    fun unknownProgramShowsRawWithNoApproval() {
        val view = f.rows.first { it.actions.any { action -> action is DecodedActionUnknown } }
        val unknown = view.actions.filterIsInstance<DecodedActionUnknown>().single()
        val bytes = unknown.dataHex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val raw = Ix(unknown.programId, unknown.accounts, Base64.getEncoder().encodeToString(bytes))
        val review = ProposalReview(f.snapshot(view), listOf(raw), view.simulation)
        compose.setContent {
            OsTheme(darkTheme = true) {
                Surface(Modifier.fillMaxSize()) {
                    ReviewContent(review, f.voter, f.now, false, {}, {}, {})
                }
            }
        }
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        compose.onNodeWithTag("review-scroll").performScrollToNode(hasText("Raw"))
        compose.onNodeWithText("Raw").performClick()
        compose.onNodeWithTag("review-scroll").performScrollToNode(hasText(unknown.programId.value))
        compose.onNodeWithText(unknown.programId.value).assertIsDisplayed()
        capture("unknown-raw")
    }

    @Test fun watchAndRefreshNeverRetainSigningControls() {
        var member by mutableStateOf<Address?>(f.voter)
        var refreshing by mutableStateOf(false)
        val view = f.rows[5]
        val review = ProposalReview(f.snapshot(view), emptyList(), view.simulation)
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) { ReviewContent(review, member, f.now, refreshing, {}, {}, {}) }
            }
        }
        compose.onNodeWithTag("review-Approve").assertIsEnabled()
        compose.runOnIdle { refreshing = true }
        compose.onNodeWithTag("review-Approve").assertIsNotEnabled()
        compose.runOnIdle {
            member = null
            refreshing = false
        }
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        compose.onNodeWithText("Connect wallet").assertIsDisplayed()
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/proposals", "$name.png")
        file.parentFile.mkdirs()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(file.path)
        assertTrue(file.length() > 1_000)
    }

    companion object {
        private var recording: String? = null
        private var verifying: String? = null

        @JvmStatic @BeforeClass fun enableRecording() {
            recording = System.setProperty("roborazzi.test.record", "true")
            verifying = System.setProperty("roborazzi.test.verify", "false")
        }

        @JvmStatic @AfterClass fun restore() {
            if (recording == null) System.clearProperty("roborazzi.test.record")
            else System.setProperty("roborazzi.test.record", recording!!)
            if (verifying == null) System.clearProperty("roborazzi.test.verify")
            else System.setProperty("roborazzi.test.verify", verifying!!)
        }
    }
}
