package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.DROP
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.NOW
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.REMOVE
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.THRESHOLD
import com.opensquadron.app.feature.sign.*
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import java.math.BigInteger
import kotlin.test.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import org.junit.runners.model.Statement
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ConfigRecordScreensTest {
    private val systemText = TestRule { next, _ -> object : Statement() {
        override fun evaluate() {
            val previous = RuntimeEnvironment.getFontScale()
            RuntimeEnvironment.setFontScale(1.3f)
            try { next.evaluate() } finally { RuntimeEnvironment.setFontScale(previous) }
        }
    } }
    private val compose = createComposeRule()
    @get:Rule val ui: TestRule = RuleChain.outerRule(systemText).around(compose)
    private val scroll get() = compose.onNodeWithTag("review-scroll")

    private fun mount(content: () -> ProposalReview) {
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    val review = content()
                    ReviewContent(review, review.snapshot.voters.first(), NOW, false, {},
                        connect = { error("Unexpected connection") }, sign = { error("Unexpected wallet") })
                }
            }
        }
    }

    private fun show(text: String) {
        scroll.performScrollToNode(hasText(text))
        compose.onNodeWithText(text).performScrollTo().assertIsDisplayed()
    }

    /** Inspect the full line end, including the last glyph and every clipping ancestor. */
    private fun visible(text: String, tag: String? = null) {
        val target = if (tag == null) hasText(text) else hasTestTag(tag)
        scroll.performScrollToNode(target)
        val node = compose.onNode(if (tag == null) target else hasText(text) and hasAnyAncestor(target),
            useUnmergedTree = true)
        node.performScrollTo().assertIsDisplayed()
        compose.waitForIdle()
        val layouts = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        val actual = node.fetchSemanticsNode()
        val base = actual.positionInRoot
        val clip = actual.boundsInRoot
        assertTrue(actual.layoutInfo.density.fontScale >= 1.3f)
        assertEquals(text, layout.layoutInput.text.text)
        assertEquals(text.length, layout.getLineEnd(layout.lineCount - 1))
        for (i in 0 until layout.lineCount) {
            assertFalse(layout.isLineEllipsized(i))
            val end = layout.getLineEnd(i, visibleEnd = true)
            val last = layout.getBoundingBox(end - 1)
            val left = minOf(last.left, layout.getLineLeft(i))
            val right = maxOf(last.right, layout.getLineRight(i))
            val top = minOf(last.top, layout.getLineTop(i))
            val bottom = maxOf(last.bottom, layout.getLineBottom(i))
            val excess = maxOf(-left, -top, right - layout.size.width, bottom - layout.size.height,
                clip.left - base.x - left, clip.top - base.y - top,
                base.x + right - clip.right, base.y + bottom - clip.bottom)
            assertTrue(right > left && bottom > top && excess <= 1f, "Field $tag line $i excess $excess")
        }
    }

    private fun noActions() {
        SignFlowAction.entries.forEach { compose.onNodeWithTag("review-${it.name}").assertDoesNotExist() }
        compose.onNodeWithText("Connect wallet").assertDoesNotExist()
    }

    @Test @Config(qualifiers = "w320dp-h690dp-xhdpi")
    fun completedGrantShowsExactCapAndEveryKeyWithNoClippingAndRetainsRawToggle() {
        val f = ConfigRecordFixture(hasLimit = true)
        val review = f.review()
        mount { review }
        noActions()
        visible("Original settings request")
        visible("Executed. The settings may have changed since then.")
        visible(CONFIG_CAP)
        visible(CONFIG_MINT, "settings-key-0-2-0")
        visible(CONFIG_MEMBER, "settings-key-0-3-0")
        visible(CONFIG_RECIPIENT, "settings-key-0-4-0")
        visible(f.limit, "settings-key-0-5-0")
        visible(CONFIG_CREATED, "settings-key-0-6-0")
        compose.onNodeWithText("spending limits", substring = true).assertDoesNotExist()
        show("Raw")
        compose.onNodeWithText("Raw").performClick()
        show("Proposal payload hash")
        show("Data · ${review.snapshot.payload.size} bytes")
        show("Decoded")
        compose.onNodeWithText("Decoded").performClick()
        show("Vault 255")
        show("2 approvals recorded")
        noActions()
    }

    @Test fun completedRemovalNeverShowsProjectedFailureOrCurrentSpendingBalance() {
        val f = ConfigRecordFixture(actions = listOf(REMOVE))
        val review = f.review()
        mount { review }
        show("Spending limit account")
        visible(f.limit, "settings-key-0-0-0")
        listOf("No change", "action fails", "Now:", "After:", "remaining").forEach {
            compose.onNodeWithText(it, substring = true).assertDoesNotExist()
        }
        noActions()
    }

    @Test fun oldVotesStayRecordedWhileCurrentAgentAssessmentRemainsLabelled() {
        val f = ConfigRecordFixture(actions = listOf(DROP))
        f.roster[72] = 1
        f.roster[132] = 1
        val review = f.review()
        mount { review }
        show("These checks use current permissions and limits.")
        show("The proposer currently has Initiate permission only")
        compose.onNodeWithText("An agent proposed a settings change").assertDoesNotExist()
        show("2 approvals recorded")
        compose.onNodeWithText("Former voter").assertDoesNotExist()
        compose.onNodeWithText("No vote").assertDoesNotExist()
        noActions()
    }

    @Test fun rejectedCancelledAndInactiveRecordsCannotPresentAVotingTarget() {
        val rejected = ConfigRecordFixture("rejected", listOf(THRESHOLD)).review()
        val cancelled = ConfigRecordFixture("cancelled", listOf(THRESHOLD)).review()
        val stale = ConfigRecordFixture("active", listOf(THRESHOLD), stale = true).review()
        var value by mutableStateOf(rejected)
        mount { value }
        for ((review, status) in listOf(
            rejected to "Rejected. This proposal didn’t change any settings.",
            cancelled to "Cancelled. This proposal didn’t change any settings.",
            stale to "Newer settings made this request inactive. It can no longer run.",
        )) {
            compose.runOnIdle { value = review }
            show(status)
            show("1 approval required")
            compose.onNodeWithText("of 2 voters", substring = true).assertDoesNotExist()
            noActions()
        }
    }

    @Test fun incompleteRequestHasOnlyRawInspectionWithoutGuessedDetails() {
        val old = ConfigRecordFixture(actions = listOf(REMOVE)).review()
        val review = old.copy(snapshot = old.snapshot.altered(actions = emptyList()))
        mount { review }
        show("Settings details unavailable")
        show("The original settings couldn’t be verified. Refresh or inspect the raw data.")
        compose.onNodeWithText("action fails", substring = true).assertDoesNotExist()
        show("Raw")
        compose.onNodeWithText("Raw").performClick()
        show("Proposal payload hash")
        noActions()
    }

    @Test fun currentReviewStillShowsProjectionAndDecisionButtons() {
        val review = ConfigRecordFixture("active", listOf(THRESHOLD)).review()
        mount { review }
        val lines = SignRules.toSummary(review.snapshot).actions.single().description.lines
        assertTrue(lines.any { "1 approval of 2 voters" in it })
        lines.forEach(::show)
        compose.onNodeWithTag("review-Approve").assertIsEnabled()
        compose.onNodeWithTag("review-Reject").assertIsEnabled()
        compose.onNodeWithText("Original settings request").assertDoesNotExist()
    }

    @Test fun staleApprovedShowsOnlyCancellationAndTheRecordedRequestOnTheHoldSheet() {
        val review = ConfigRecordFixture("approved", listOf(THRESHOLD), stale = true).review()
        val view = review.proposal
        val member = review.snapshot.voters.first()
        val action = SignFlowAction.Cancel
        var actionSheet by mutableStateOf(false)
        val state = SignUiState(view.multisig, view.index, action, SignPhase.Ready(),
            SignRules.toSummary(review.snapshot), SignerInfo(member, "Test wallet"),
            acknowledgement = AcknowledgementState(true, false), feePreview = FeePreview(1, BigInteger.ZERO, 150_000))
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    if (!actionSheet) ReviewContent(review, member, NOW, false, {}, {}, {
                        assertEquals(action, it)
                        actionSheet = true
                    }) else Page {
                        SignContent(state, review, {}, {}, { error("No wallet release") }, {}, {}, {})
                    }
                }
            }
        }
        show("A settings change prevents this proposal from running. Current voters can still cancel.")
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.onNodeWithTag("review-Cancel").assertIsEnabled().performClick()
        compose.onNodeWithText("1 approval required").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("of 2 voters", substring = true).assertDoesNotExist()
        compose.onNodeWithText("This proposal changes squadron settings.", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("sign-hold").assertIsNotEnabled()
    }
}
