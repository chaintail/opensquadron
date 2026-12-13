package com.opensquadron.app.feature.sign

import com.opensquadron.app.data.live.BatchFixture
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.proposals.*
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.ProposalViewKind
import org.junit.Test

class BatchReadOnlyTest {
    @Test fun everyActionIsDeniedBeforeTheWalletBlockhashOrSimulation() {
        for (status in listOf("active", "approved", "cancelled", "executed")) {
            val f = BatchFixture(1, if (status == "executed") 1 else 0, status)
            val review = f.review()
            val snapshot = review.snapshot
            val signer = snapshot.voters.first()
            assertEquals(ProposalViewKind.V_batch, snapshot.proposal.kind)
            assertContentEquals(f.records.getValue(f.tx).bytes, snapshot.transactionAccountBytes)
            assertTrue(snapshot.payload.isEmpty())
            assertFailsWith<IllegalArgumentException> { SignCrypto.extractCanonicalPayload(snapshot.transactionAccountBytes) }
            assertNull(review.simulation)
            assertTrue(review.instructions.isEmpty())
            assertTrue(review.choices(signer, BatchFixture.NOW).isEmpty())
            assertTrue(review.choices(null, BatchFixture.NOW).isEmpty())
            val initial = f.methods.toList()
            for (action in SignFlowAction.entries) {
                assertFalse(review.allows(action, BatchFixture.NOW))
                val blocked = assertIs<SignBlock.ActionUnavailable>(SignRules.blockFor(action, snapshot, signer, BatchFixture.NOW))
                assertEquals(ActionUnavailableReason.UnsupportedBatch, blocked.reason)
                val outcome = runBlocking { f.gateway.prepareTransaction(action, snapshot, signer) }
                assertIs<BuildTransactionResult.Failure>(outcome)
            }
            assertEquals(initial, f.methods)
        }
    }

    @Test fun onlyTheExactParentLinkRoundTripsWithNoWalletParametersOrChildScope() {
        val f = BatchFixture()
        val view = f.review().proposal
        val proposal = AppLink.Proposal(view.multisig, view.index)
        val share = proposal.httpsUri()
        assertTrue(share.endsWith("/s/${f.ms}/proposals/${f.index}"))
        assertEquals(proposal, AppLinks.sharedProposal(share))
        assertEquals(proposal, AppLinks.parseUrl(proposal.appUri))
        assertEquals(f.target, ProposalTarget.parse(view.multisig.value, view.index.value))
        assertEquals("proposal/${f.ms}/${f.index}", f.target.route)
        for (extra in listOf("?execute=1", "?child=4", "#sign", "/4", "/${f.child(1)}")) {
            assertNull(AppLinks.sharedProposal(share + extra))
        }
    }

    @Test fun headerChangesBetweenDiscoveryAndClockReadCannotCreateASnapshot() {
        val f = BatchFixture()
        f.record = { read, key, record ->
            if (read.keys.getOrNull(1) == f.tx && key == f.proposal) record.edited { it.put(62, 7.toByte()) }
            else record
        }
        val result = runBlocking { f.gateway.readVerifiedProposal(f.target.multisig, f.target.index) }
        assertIs<SignReadResult.EndpointMismatch>(result)
        assertTrue(f.calls.none { f.child(1) in it.keys })
        f.record = { _, _, row -> row }
        f.genesis = { if (it == f.pair.primary) "devnet" else BatchFixture.MAINNET }
        assertIs<DetailRead.Problem>(f.load())
    }
}
