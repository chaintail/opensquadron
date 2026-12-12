package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.wallet.SignOutcome
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.*
import org.junit.Test

class WalletReleaseTest {
    @Test fun releaseRechecksAfterAuthorizationAndExpiresWithTheTrip() = runTest {
        val f = ProposalFixtures
        val view = f.rows[5]
        val snapshot = f.snapshot(view)
        val tx = PreparedTx(
            txB64 = "", purpose = PreparedTxPurpose.V_proposal_vote, multisig = view.multisig,
            transactionIndex = view.index, feePayer = f.voter, requiredSigners = listOf(f.voter),
            squadsInstructions = listOf("proposal_approve"), preludePrograms = emptyList(),
            computeUnitLimit = 150_000, lastValidBlockHeight = 100,
        )
        val action = SignFlowAction.Approve
        val intent = SignIntentFactory.intentFor(action, snapshot)
        val prepared = PreparedSignContext(action, snapshot, tx, intent, null, f.now)
        val store = VerifiedEvidenceStore()
        var current = true
        var reads = 0
        assertFalse(store.beforeRelease(tx, intent))
        store.duringWallet(prepared, { reads++; current }) {
            assertFalse(store.beforeRelease(tx.copy(lastValidBlockHeight = 110), intent))
            assertFalse(store.beforeRelease(tx, intent.copy(transactionIndex = U64("7"))))
            assertEquals(0, reads)
            current = false
            assertFalse(store.beforeRelease(tx, intent))
            assertEquals(1, reads)
            current = true
            assertFalse(store.beforeRelease(tx, intent))
            SignOutcome.Busy
        }
        store.duringWallet(prepared, { reads++; current }) {
            assertTrue(store.beforeRelease(tx, intent))
            assertFalse(store.beforeRelease(tx, intent))
            SignOutcome.Busy
        }
        assertEquals(2, reads)
        assertFalse(store.beforeRelease(tx, intent))
    }
}
