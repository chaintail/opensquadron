package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.feature.proposals.ProposalReview
import com.opensquadron.app.feature.proposals.ProposalTarget
import java.math.BigInteger
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.AddressLookupTable
import org.junit.Test

class CanonicalReviewTest {
    private val f = ProposalFixtures
    private val view = f.rows[5]
    private val original = f.snapshot(view)
    private val sig = Sig(Base58.encode(ByteArray(64) { 13 }))

    @Test fun routeBindsBothArgumentsAndBothLinkForms() {
        assertEquals("proposal/{multisig}/{index}", ProposalFeature.route)
        assertEquals(listOf(AppLink.PROPOSAL_LINK_PATTERN, AppLink.PROPOSAL_WEB_LINK_PATTERN), ProposalFeature.links)
    }

    @Test fun sameReviewAllowsAdvancingSlotsButRejectsChangedAuthorityEvidence() {
        fun same(next: ProposalView) = SignRules.sameShown(original, f.snapshot(next))
        val accounts = view.read.accounts
        val later = accounts.reversed().map { it.copy(slot = it.slot + 1) }
        assertTrue(same(view.copy(read = view.read.copy(accounts = later))))
        assertFalse(same(view.copy(read = view.read.copy(accounts = accounts.map { it.copy(slot = it.slot - 1) }))))
        assertFalse(same(view.copy(read = view.read.copy(accounts = accounts.drop(1)))))
        assertFalse(same(view.copy(read = view.read.copy(accounts = accounts.map { it.copy(dataHash = "0".repeat(64)) }))))
        assertFalse(same(view.copy(read = view.read.copy(endpoints = view.read.endpoints.reversed()))))
        assertFalse(same(view.copy(approved = emptyList())))
        assertFalse(same(view.copy(rejected = listOf(f.voter))))
        assertFalse(same(view.copy(cancelled = listOf(f.voter))))
        assertFalse(same(view.copy(statusAt = view.statusAt + 1)))
        assertFalse(same(view.copy(executableAt = f.now)))
        assertFalse(same(view.copy(creator = f.squad.members.first { it.key != view.creator }.key)))
        assertFalse(same(view.copy(multisig = f.voter)))
        assertFalse(SignRules.sameShown(original, f.snapshot(view, f.squad.timeLockSec + 1)))
        assertTrue(SignRules.hasIncompleteDecode(view.copy(actions = emptyList())))
    }

    @Test fun compareLookupTablesByAddressAndContents() {
        fun snapshot(address: Address, key: Address = f.voter) = VerifiedProposalSnapshot(
            proposal = view, voters = original.voters, executors = original.executors,
            timeLockSec = original.timeLockSec, slot = original.slot,
            payload = byteArrayOf(1), transactionAccountBytes = byteArrayOf(2),
            lookupTables = listOf(AddressLookupTable(key.value, listOf(address.value))),
            chainNowMs = f.now, readAtLocalMs = f.now,
        )
        val saved = snapshot(view.creator)
        assertTrue(SignRules.sameShown(saved, snapshot(view.creator)))
        assertFalse(SignRules.sameShown(saved, snapshot(f.squad.multisig)))
        assertFalse(SignRules.sameShown(saved, snapshot(view.creator, f.squad.multisig)))
    }

    @Test fun approvalRechecksTheSimulationAndRejectsAChangedEffect() = runTest {
        val seen = requireNotNull(view.simulation)
        val review = ProposalReview(original, listOf(Ix(f.voter, emptyList(), "")), seen)
        val vote = PreparedTx(
            txB64 = "", purpose = PreparedTxPurpose.V_proposal_vote, multisig = view.multisig,
            transactionIndex = view.index, feePayer = f.voter, requiredSigners = listOf(f.voter),
            squadsInstructions = listOf("proposal_approve"), preludePrograms = emptyList(),
            computeUnitLimit = 150_000, lastValidBlockHeight = 100,
        )
        val action = SignFlowAction.Approve
        val prepared = PreparedSignContext(action, original, vote, SignIntentFactory.intentFor(action, original), null, f.now)
        assertTrue(reviewMatches(review, prepared) { seen })
        assertFalse(reviewMatches(review, prepared) { seen.copy(verdict = SimulationCheckVerdict.V_unconfirmed) })
        assertFalse(reviewMatches(review, prepared) { seen.copy(verdict = SimulationCheckVerdict.V_contradicted) })
        assertFalse(reviewMatches(null, prepared) { error("Missing review must stop") })
        assertFalse(reviewMatches(review, prepared.copy(action = SignFlowAction.ApproveAndExecute)) { error("Combined") })
    }

    @Test fun priorSendIsScopedToTheProposalAndWallet() {
        val pending = PendingSubmissionStore.inMemory()
        val target = ProposalTarget(view.multisig, view.index)
        pending.save(PendingSubmission(view.multisig, view.index, SignFlowAction.Reject, f.voter, sig, 10, f.now))
        assertEquals(SignFlowAction.Reject, pendingAction(pending, target, f.voter))
        assertNull(pendingAction(pending, target, null))
        assertNull(pendingAction(pending, target, f.squad.members.first().key))
        assertNull(pendingAction(pending, target.copy(multisig = f.voter), f.voter))
        assertNull(pendingAction(pending, target.copy(index = U64("5")), f.voter))
    }

    @Test fun confirmationAndFailureWordingNeverConflateVoteExecutionAndFill() {
        val vote = SignResultOutcome.Confirmed(SignFlowAction.Approve, "Approved", sig, f.now, null, null, null)
        assertEquals("Approval recorded", vote.heading())
        assertTrue(vote.detail().contains("separate signature"))
        assertEquals("Rejection vote recorded", vote.copy(action = SignFlowAction.Reject).heading())
        assertEquals("Cancellation vote recorded", vote.copy(action = SignFlowAction.Cancel).heading())
        val request = vote.copy(action = SignFlowAction.Execute,
            settlement = SignRules.buildSettlementUi(sig, f.now, null, f.now, true))
        assertEquals("Request sent", request.heading())
        val interrupted = SignResultOutcome.Failed("Error", "RPC https://secret.invalid/hidden?token=private")
        assertFalse(interrupted.safeDetail().contains("secret"))
        assertFalse(interrupted.safeDetail().contains("private"))
        assertEquals(BigInteger.valueOf(5_001), FeePreview(1, BigInteger.ONE, 150_000).estimatedLamports)
    }
}
