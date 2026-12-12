package com.opensquadron.app.feature.sign

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.feature.proposals.DISAGREEMENT
import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.feature.proposals.ProposalReview
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import java.math.BigInteger
import kotlin.test.assertEquals
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class SignSheetScreenTest {
    @get:Rule val compose = createComposeRule()
    private val f = ProposalFixtures
    private val view = f.rows[5]
    private val review = ProposalReview(f.snapshot(view), emptyList(), view.simulation)
    private val action = SignFlowAction.Approve

    private fun ready(ack: Boolean) = SignUiState(
        multisig = view.multisig, proposalIndex = view.index, action = action,
        phase = SignPhase.Ready(), signer = SignerInfo(f.voter, "Test wallet"),
        proposal = SignRules.toSummary(review.snapshot),
        acknowledgement = AcknowledgementState(true, ack),
        hold = SignRules.buildHoldState(action, view.index,
            if (ack) HoldUiPhase.Idle else HoldUiPhase.Locked, 0f, ack, true),
        feePreview = FeePreview(1, BigInteger.ZERO, 150_000),
    )

    @Test fun onlyAcknowledgedFreshReviewAllowsAFullHold() {
        var state by mutableStateOf(ready(false))
        var released = 0
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    Page {
                        SignContent(state, review, {}, { state = ready(it) }, { released++ }, {}, {}, {})
                    }
                }
            }
        }
        compose.onNodeWithText("Approve proposal").assertIsDisplayed()
        compose.onNodeWithText("Estimated fee", substring = true).assertExists()
        compose.onNodeWithTag("sign-hold").assertIsNotEnabled()
        compose.onNodeWithTag("sign-ack").performScrollTo().performClick()
        compose.onNodeWithTag("sign-hold").performScrollTo().assertIsEnabled()
        compose.onNodeWithTag("sign-hold").performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(0, released)
        compose.onNodeWithTag("sign-hold").performSemanticsAction(SemanticsActions.OnLongClick)
        compose.waitForIdle()
        assertEquals(1, released)
        compose.runOnIdle { state = ready(true).copy(phase = SignPhase.Ready(changed = true)) }
        compose.onNodeWithTag("sign-hold").assertDoesNotExist()
        compose.runOnIdle { state = ready(true).copy(phase = SignPhase.Blocked(SignBlock.EndpointMismatch(view.read.endpoints))) }
        compose.onNodeWithText(DISAGREEMENT).assertExists()
        compose.onNodeWithTag("sign-hold").assertDoesNotExist()
        compose.onNodeWithTag("sign-ack").assertDoesNotExist()
    }

    @Test fun approvalNeverExecutesAndOnlyAnUnlockedExecutorGetsTheNextReview() {
        val approved = f.snapshot(f.rows[4])
        val outcome = SignResultOutcome.Confirmed(
            action, action.resultWord, Sig(Base58.encode(ByteArray(64) { 17 })), f.now,
            SignRules.toSummary(approved), 60_000L, null, approved,
        )
        var result by mutableStateOf(outcome)
        var next: VerifiedProposalSnapshot? = null
        compose.setContent {
            OsTheme(darkTheme = true) {
                Surface(Modifier.fillMaxSize()) {
                    Page {
                        SignContent(ready(false).copy(phase = SignPhase.Result(result)), review, {}, {},
                            { error("No wallet") }, {}, {}, { next = it })
                    }
                }
            }
        }
        compose.onNodeWithText("Approval recorded").assertIsDisplayed()
        compose.onNodeWithText("Execution unlocks", substring = true).assertExists()
        compose.onNodeWithTag("next-execution").assertDoesNotExist()
        compose.onNodeWithTag("sign-hold").assertDoesNotExist()
        compose.runOnIdle { result = outcome.copy(unlockRemainingMs = 0L) }
        compose.onNodeWithTag("next-execution").performScrollTo().performClick()
        assertEquals(approved, next)
    }
}
