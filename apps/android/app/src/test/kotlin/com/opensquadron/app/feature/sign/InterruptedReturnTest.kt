package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.WalletFailure
import kotlin.test.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@OptIn(ExperimentalCoroutinesApi::class)
class InterruptedReturnTest {
    private val f = SignFlowStateHolderTest()
    private val now = 1_700_000_120_000L
    private val target = ProposalTarget(f.multisig, f.proposalIndex)
    private val submission = PendingSubmission(f.multisig, f.proposalIndex, SignFlowAction.Reject, f.member2,
        Sig(Base58.encode(ByteArray(64) { 22 })), 1234L, now)

    @Test fun aNewStoreForTheSameAppLosesAFallbackReceiptEvenWithoutProcessDeath() {
        val context = RuntimeEnvironment.getApplication()
        val first = PendingSubmissionStore.preferences(context, "interrupted-return")
        first.retainInMemoryFallback(submission)
        assertEquals(SignFlowAction.Reject, pendingAction(first, target, f.member2))
        val reopened = PendingSubmissionStore.preferences(context, "interrupted-return")
        assertNull(pendingAction(reopened, target, f.member2))
    }

    @Test fun aLostCallbackAfterTheWalletReceivesTheBytesLeavesNoReturnRecord() = runTest {
        val disk = PendingSubmissionStore.inMemory()
        val chain = f.MutableChainState(chainNowMs = now)
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = disk,
            nowMs = { now }, signRoute = SignRoute.SignAndSend, onSignAndSend = {
                throw WalletFailure.Other("lost callback")
            }) }
        holder.reject(f.multisig, f.proposalIndex)
        advanceUntilIdle()
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertTrue(failed.unsettled)
        assertNull(failed.signature)
        assertEquals(1, wallet.signAndSendCalls.size)
        assertEquals(0, chain.sendCalls)
        holder.dismiss()
        assertNull(pendingAction(disk, target, f.member2))
    }

    @Test fun theResultCurrentlyDropsTheStorageWarningAndRendersGenericUnknownCopy() {
        val failed = SignResultOutcome.Failed("Check proposal",
            "The transaction was sent, but this device could not save its status. Check the proposal before signing again.",
            signature = submission.signature, unsettled = true, pendingOutcome = PendingSendOutcome.Unknown,
            pendingSigner = f.member2)
        assertEquals(failed.copy(message = SignRules.TRANSACTION_UNKNOWN_MESSAGE).safeDetail(), failed.safeDetail())
        assertFalse(failed.safeDetail().contains("save"))
    }
}
