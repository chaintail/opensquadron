package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.WalletFailure
import kotlin.test.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.U64
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class WalletDispatchRecoveryTest {
    private val f = SignFlowStateHolderTest()
    private val now = 1_700_000_120_000L
    private val chain = f.MutableChainState(chainNowMs = now)
    private val disk = InMemoryLinkStore()
    private val key = KeyValuePendingSubmissionStore.STORAGE_KEY
    private val target = ProposalTarget(f.multisig, f.proposalIndex)
    private val marker = WalletDispatch(f.multisig, f.proposalIndex, SignFlowAction.Reject, f.member2,
        295_000_001L, chain.snapshotSlot, now)
    private fun reopened() = KeyValuePendingSubmissionStore(disk)
    private fun pending() = pendingAction(reopened(), target, f.member2)
    private fun failure(holder: SignFlowStateHolder) =
        assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)

    private fun TestScope.hold(holder: SignFlowStateHolder, action: SignFlowAction = SignFlowAction.Reject) {
        when (action) {
            SignFlowAction.Approve -> holder.approve(f.multisig, f.proposalIndex)
            SignFlowAction.Reject -> holder.reject(f.multisig, f.proposalIndex)
            SignFlowAction.Cancel -> holder.cancel(f.multisig, f.proposalIndex)
            else -> error("Not a single vote")
        }
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
    }

    private fun TestScope.checkAfterRestart(current: () -> Boolean = { true }): String {
        val priorPreparations = chain.prepareCalls
        val journal = reopened()
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = journal,
            nowMs = { now }, scopeStillValid = { current() }) }
        val click = assertNotNull(pendingCheck(journal, target, f.member2, holder) { true })
        assertIs<SignPhase.Idle>(holder.state.value.phase)
        click()
        advanceUntilIdle()
        val phase = assertIs<SignPhase.CheckedSubmission>(holder.state.value.phase)
        assertNull(phase.signature)
        assertNull(holder.state.value.action)
        holder.retry()
        holder.approve(f.multisig, f.proposalIndex)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        assertEquals(phase, holder.state.value.phase)
        assertEquals(priorPreparations, chain.prepareCalls)
        assertEquals(0, wallet.sessionCount)
        assertEquals(0, chain.signatureCheckCalls)
        assertEquals(0, chain.sendCalls)
        return phase.detail
    }

    @Test fun cancellationAfterHandOffSurvivesAColdRestartUntilThisMembersVoteIsObserved() = runTest {
        val before = TestScope()
        var recordedBeforeBytes = false
        val (holder, wallet) = with(f) { before.createHarness(chain, pendingSubmissionStore = reopened(),
            nowMs = { now }, signRoute = SignRoute.SignAndSend, onSignAndSend = {
                recordedBeforeBytes = pending() == SignFlowAction.Reject
                awaitCancellation()
            }) }
        try {
            holder.reject(f.multisig, f.proposalIndex)
            before.runCurrent()
            holder.onHoldProgress(1f)
            before.runCurrent()
            assertEquals(1, wallet.signAndSendCalls.size)
            assertTrue(recordedBeforeBytes)
            assertIs<SignPhase.Wallet>(holder.state.value.phase)
        } finally {
            before.cancel()
            before.runCurrent()
        }
        assertEquals(SignFlowAction.Reject, pending())
        chain.rejected += f.member1
        assertTrue(checkAfterRestart().contains("No matching vote"))
        assertNotNull(pending())
        chain.rejected += f.member2
        assertTrue(checkAfterRestart().contains("rejection"))
        assertNull(pending())
        assertEquals(2, chain.dispatchExpiryCalls)
    }

    @Test fun lostCancellationVoteCallbackCanOnlyTriggerAReadOnExplicitRetry() = runTest {
        chain.status = ProposalStatus.V_approved
        chain.approved += f.member2
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = reopened(),
            nowMs = { now }, signRoute = SignRoute.SignAndSend,
            onSignAndSend = { throw WalletFailure.Other("private wallet error") }) }
        hold(holder, SignFlowAction.Cancel)
        assertEquals(SubmissionNotice.State.NoReceipt, failure(holder).receiptState)
        assertEquals(SignFlowAction.Cancel, pending())
        assertEquals(0, chain.dispatchExpiryCalls)
        val prepared = chain.prepareCalls
        chain.cancelled += f.member2
        holder.retry()
        advanceUntilIdle()
        val detail = assertIs<SignPhase.CheckedSubmission>(holder.state.value.phase).detail
        assertTrue(detail.contains("cancellation"))
        assertFalse(detail.contains("private wallet error"))
        assertNull(pending())
        assertEquals(1, wallet.sessionCount)
        assertEquals(1, chain.dispatchExpiryCalls)
        assertEquals(prepared, chain.prepareCalls)
        assertEquals(0, chain.sendCalls)
    }

    @Test fun noMatchingVoteRequiresExpiryAndFreshAgreementForThisExactIndex() = runTest {
        reopened().reserve(marker)
        assertTrue(checkAfterRestart().contains("No matching vote"))
        chain.dispatchExpirySlot = chain.snapshotSlot + 1
        assertTrue(checkAfterRestart().contains("Couldn’t verify"))
        chain.snapshotSlot++
        chain.endpointMismatch = true
        assertTrue(checkAfterRestart().contains("Couldn’t verify"))
        chain.endpointMismatch = false
        chain.alterView = { it.copy(index = U64("9007199254740992")) }
        assertTrue(checkAfterRestart().contains("Couldn’t verify"))
        chain.alterView = { it.copy(read = it.read.copy(accounts = it.read.accounts.dropLast(1))) }
        assertTrue(checkAfterRestart().contains("Couldn’t verify"))
        chain.alterView = { it }
        assertNotNull(pending())
        assertTrue(checkAfterRestart().contains("can no longer land"))
        assertNull(pending())
    }

    @Test fun changingWalletDuringTheReadOrReceivingAnOlderSnapshotCannotClearTheMarker() = runTest {
        reopened().reserve(marker)
        chain.rejected += f.member2
        chain.snapshotSlot--
        assertTrue(checkAfterRestart().contains("Couldn’t verify"))
        chain.snapshotSlot++
        var current = true
        chain.alterView = { current = false; it }
        assertTrue(checkAfterRestart { current }.contains("changed"))
        assertNotNull(pending())
        chain.alterView = { it }
        chain.rejected.clear()
        chain.status = ProposalStatus.V_rejected
        assertTrue(checkAfterRestart().contains("can’t tell whether"))
        assertNull(pending())
    }

    @Test fun successfulProbeButFailedReservationStopsBeforeAnyTransactionLeavesTheApp() = runTest {
        val readOnly = object : LinkKeyValueStore by disk {
            override fun putString(key: String, value: String) {
                if (key != this@WalletDispatchRecoveryTest.key) disk.putString(key, value)
            }
        }
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = KeyValuePendingSubmissionStore(readOnly),
            nowMs = { now }, signRoute = SignRoute.SignAndSend) }
        hold(holder)
        assertTrue(failure(holder).safeDetail().contains("Nothing was sent"))
        assertFalse(failure(holder).unsettled)
        assertEquals(1, wallet.sessionCount)
        assertTrue(wallet.signedTransactions.isEmpty())
        assertNull(pending())
        assertEquals(0, chain.sendCalls)
    }

    @Test fun aDeclineClearsTheExactPreflightMarkerAndNeverPollsOrSends() = runTest {
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = reopened(),
            nowMs = { now }, signRoute = SignRoute.SignAndSend, onSignAndSend = { throw WalletFailure.Declined() }) }
        hold(holder)
        assertEquals(SignRules.WALLET_DECLINED_MESSAGE, failure(holder).message)
        assertEquals(1, wallet.signAndSendCalls.size)
        assertNull(pending())
        assertEquals(0, chain.confirmCalls)
        assertEquals(0, chain.sendCalls)
    }

    @Test fun postBroadcastDiskFailureRetainsReceiptInRamAndOnlyTheProposalAfterRestart() = runTest {
        val fullAfterRelease = object : LinkKeyValueStore by disk {
            override fun putString(key: String, value: String) {
                if ("signature" in value) throw IllegalStateException("disk full")
                disk.putString(key, value)
            }
        }
        val journal = KeyValuePendingSubmissionStore(fullAfterRelease)
        val (holder, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = journal,
            nowMs = { now }, signRoute = SignRoute.SignAndSend) }
        hold(holder)
        val result = failure(holder)
        val signature = assertNotNull(result.signature)
        assertEquals(SubmissionNotice.State.MemoryOnly, result.receiptState)
        assertEquals(signature, journal.loadForProposal(f.multisig, f.proposalIndex, f.member2).single().signature)
        assertEquals(SubmissionNotice.State.MemoryOnly, journal.notices(f.multisig, f.member2).single().state)
        assertFalse(assertNotNull(disk.getString(key)).contains(signature.value))
        assertEquals(SubmissionNotice.State.NoReceipt, reopened().notices(f.multisig, f.member2).single().state)
        assertEquals(1, wallet.signAndSendCalls.size)
        chain.rejected += f.member2
        assertTrue(checkAfterRestart().contains("rejection"))
        assertNull(pending())
    }

    @Test fun signOnlyCallbackInterruptedOrSignedButUnrecordableNeverReachesTheProvider() = runTest {
        val (first, interruptedWallet) = with(f) { createHarness(chain, pendingSubmissionStore = reopened(),
            nowMs = { now }, onSignTransactions = { throw WalletFailure.Other("wallet-private-message") }) }
        hold(first, SignFlowAction.Approve)
        assertFalse(failure(first).unsettled)
        assertTrue(failure(first).safeDetail().contains("did not broadcast"))
        assertFalse(failure(first).safeDetail().contains("wallet-private-message"))
        assertEquals(1, interruptedWallet.signTransactionCalls.size)
        val full = object : PendingSubmissionStore by reopened() {
            override fun save(submission: PendingSubmission) = throw PendingSubmissionPersistenceException("disk full")
        }
        val (second, signed) = with(f) { createHarness(chain, pendingSubmissionStore = full, nowMs = { now }) }
        hold(second, SignFlowAction.Approve)
        assertEquals(1, signed.signTransactionCalls.size)
        assertTrue(failure(second).safeDetail().contains("Nothing was sent"))
        assertFalse(failure(second).unsettled)
        assertNull(pending())
        assertEquals(0, chain.sendCalls)
    }

    @Test fun providerUncertaintyAfterAnAppSendChecksOnlyTheExactSignatureOnReturn() = runTest {
        chain.sendResult = SendResult.Failure("ambiguous write")
        val (first, wallet) = with(f) { createHarness(chain, pendingSubmissionStore = reopened(), nowMs = { now }) }
        hold(first, SignFlowAction.Approve)
        val sig = assertNotNull(failure(first).signature)
        assertEquals(1, wallet.sessionCount)
        assertEquals(1, chain.sendCalls)
        val journal = reopened()
        assertEquals(SubmissionNotice.State.Receipt, journal.notices(f.multisig, f.member2).single().state)
        val (next, nextWallet) = with(f) { createHarness(chain, pendingSubmissionStore = journal, nowMs = { now }) }
        val click = assertNotNull(pendingCheck(journal, target, f.member2, next) { true })
        val prepares = chain.prepareCalls
        chain.signatureCheckResult = SignatureCheckResult.Unknown("waiting")
        assertEquals(0, chain.signatureCheckCalls)
        click()
        advanceUntilIdle()
        assertEquals(sig, failure(next).signature)
        chain.approved += f.member2
        chain.status = ProposalStatus.V_approved
        chain.signatureCheckResult = SignatureCheckResult.Landed(SignatureStatus(sig, chain.snapshotSlot, Commitment.V_finalized, null))
        next.retry()
        advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(next.state.value.phase).outcome)
        assertEquals(sig, confirmed.signature)
        assertNull(confirmed.executionCandidate)
        assertEquals(2, chain.signatureCheckCalls)
        assertEquals(1, chain.sendCalls)
        assertEquals(prepares, chain.prepareCalls)
        assertEquals(0, nextWallet.sessionCount)
        assertNull(pending())
    }
}
