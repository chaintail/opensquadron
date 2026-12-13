package com.opensquadron.app.feature.sign

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class PendingArrivalTest {
    @get:Rule val compose = createComposeRule()
    private val f = SignFlowStateHolderTest()
    private val now = 1_700_000_120_000L
    private val scope = TestScope()
    private val pending = PendingSubmissionStore.inMemory()
    private val chain = f.MutableChainState(
        status = ProposalStatus.V_approved, chainNowMs = now,
        approved = mutableListOf(f.member1, f.member2),
    )
    private val harness = with(f) { scope.createHarness(chain, pendingSubmissionStore = pending, nowMs = { now }) }
    private val holder get() = harness.first
    private val sig = Sig(Base58.encode(ByteArray(64) { 31 }))
    private val other = PendingSubmission(f.multisig, f.proposalIndex, SignFlowAction.Execute, f.member1, sig, 100, now)
    private val target = ProposalTarget(f.multisig, f.proposalIndex)
    private val landed = SignatureCheckResult.Landed(SignatureStatus(sig, chain.snapshotSlot, Commitment.V_finalized, null))
    private val pair = EndpointPair("https://rpc.alpha.example/rpc", "https://rpc.beta.test/rpc")

    @After fun stop() { scope.cancel() }

    private fun assertReadOnly() {
        assertEquals(0, chain.prepareCalls)
        assertEquals(0, chain.sendCalls)
        assertTrue(harness.second.payloadsPerSession.isEmpty())
        assertFalse(holder.state.value.hold.enabled)
    }

    @Test fun linkWithAnotherMembersPendingExecutionRequiresSeparateCheckThenReviewAndNewAction() {
        pending.save(other)
        chain.signatureCheckResult = SignatureCheckResult.Expired(101, 102)
        val url = AppLink.Proposal(f.multisig, f.proposalIndex).httpsUri()
        val invitation = assertNotNull(AppLinks.sharedProposal(url))
        val destination = assertNotNull(ProposalTarget.parse(invitation.multisig.value, invitation.index.value))
        var revision by mutableIntStateOf(0)
        compose.setContent {
            val state by holder.state.collectAsState()
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    if (state.phase == SignPhase.Idle) {
                        val review = remember(revision) {
                            val detail = runBlocking { loadReview(destination, pair, harness.third) { _, _ -> error("approved") } }
                            assertIs<DetailRead.Ready>(detail).review
                        }
                        val status = pendingCheck(pending, destination, f.member2, holder) { true }
                        ReviewContent(review, f.member2, now, false, {}, {}, { action ->
                            holder.selectAction(f.multisig, f.proposalIndex, action, review.projection, review.snapshot)
                        }, checkPending = status)
                    } else {
                        Page {
                            SignContent(state, null, { holder.dismiss(); revision++ }, {}, {}, holder::retry, {},
                                { error("No execution handoff from a receipt") })
                        }
                    }
                }
            }
        }
        compose.onNodeWithTag("review-check-pending").assertIsDisplayed()
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        assertEquals(0, chain.signatureCheckCalls)
        assertReadOnly()
        compose.onNodeWithTag("review-check-pending").performClick()
        scope.advanceUntilIdle()
        compose.onNodeWithText("Another member’s submission expired.").assertExists()
        assertEquals(1, chain.signatureCheckCalls)
        assertNull(pendingAction(pending, target, f.member2))
        holder.execute(f.multisig, f.proposalIndex)
        holder.retry()
        scope.advanceUntilIdle()
        assertIs<SignPhase.CheckedSubmission>(holder.state.value.phase)
        assertReadOnly()
        compose.onNodeWithText("Back to proposal").performScrollTo().performClick()
        compose.onNodeWithTag("review-Execute").assertIsEnabled()
        assertReadOnly()
        compose.onNodeWithTag("review-Execute").performClick()
        scope.advanceUntilIdle()
        assertEquals(1, chain.prepareCalls)
        assertEquals(0, chain.sendCalls)
        assertTrue(harness.second.payloadsPerSession.isEmpty())
    }

    @Test fun unknownSubmissionKeepsTheDuplicateLockThroughRetryWithoutPreparing() {
        pending.save(other)
        chain.signatureCheckResult = SignatureCheckResult.Unknown("waiting")
        val check = assertNotNull(pendingCheck(pending, target, f.member2, holder) { true })
        check()
        check()
        scope.advanceUntilIdle()
        assertEquals(1, chain.signatureCheckCalls)
        assertEquals(SignFlowAction.Execute, pendingAction(pending, target, f.member2))
        assertReadOnly()
        chain.signatureCheckResult = landed
        holder.retry()
        scope.advanceUntilIdle()
        val settled = assertIs<SignPhase.CheckedSubmission>(holder.state.value.phase)
        assertEquals(other.signature, settled.signature)
        assertEquals("Another member’s execution was confirmed.", settled.detail)
        assertNull(pendingAction(pending, target, f.member2))
        assertReadOnly()
    }

    @Test fun lockedScopeOrDisappearingRecordNeverTurnsAStatusCheckIntoAnAction() {
        pending.save(other)
        assertNull(pendingCheck(pending, target, null, holder) { true })
        val locked = assertNotNull(pendingCheck(pending, target, f.member2, holder) { false })
        locked()
        assertEquals(SignPhase.Idle, holder.state.value.phase)
        val check = assertNotNull(pendingCheck(pending, target, f.member2, holder) { true })
        pending.clear(other.multisig, other.index, other.action, other.signer)
        check()
        scope.advanceUntilIdle()
        assertIs<SignPhase.CheckedSubmission>(holder.state.value.phase)
        assertEquals(0, chain.signatureCheckCalls)
        assertReadOnly()
    }

    @Test fun ownApprovalReceiptDoesNotOfferImmediateExecution() {
        pending.save(other.copy(action = SignFlowAction.Approve, signer = f.member2))
        chain.signatureCheckResult = landed
        assertNotNull(pendingCheck(pending, target, f.member2, holder) { true }).invoke()
        scope.advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertNull(confirmed.executionCandidate)
        assertEquals(sig, confirmed.signature)
        assertReadOnly()
    }
}
