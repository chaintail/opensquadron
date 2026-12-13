package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.wallet.SOLANA_MAINNET
import kotlin.test.*
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

class WalletDispatchStoreTest {
    private val f = SignFlowStateHolderTest()
    private val key = KeyValuePendingSubmissionStore.STORAGE_KEY
    private val disk = InMemoryLinkStore()
    private val store = KeyValuePendingSubmissionStore(disk)
    private val target = ProposalTarget(f.multisig, f.proposalIndex)
    private val marker = WalletDispatch(f.multisig, f.proposalIndex, SignFlowAction.Reject,
        f.member2, 295_000_001L, 318_000_004L, 1_700_000_000_000L)
    private val receipt = PendingSubmission(marker.multisig, marker.index, marker.action, marker.signer,
        Sig(Base58.encode(ByteArray(64) { 52 })), marker.lastValidBlockHeight, marker.recordedAtMs - 1)
    private fun restored() = KeyValuePendingSubmissionStore(disk)
    private fun conflict() = restored().findConflict(f.multisig, f.proposalIndex, marker.action, f.member2)

    @Test fun canonicalMarkerRemembersOnlyTheExactMainnetProposalVoteAndFreshnessBounds() {
        store.verifyWritable()
        store.reserve(marker)
        assertEquals("[${marker.encode()}]", disk.getString(key))
        assertTrue(assertNotNull(disk.getString(key)).contains(SOLANA_MAINNET))
        assertFalse(assertNotNull(disk.getString(key)).contains(receipt.signature.value))
        assertTrue(restored().loadForProposal(f.multisig, f.proposalIndex, f.member2).isEmpty())
        assertEquals(marker, assertIs<PendingConflict.AwaitingReceipt>(conflict()).dispatch)
        SignFlowAction.entries.forEach { action ->
            assertIs<PendingConflict.AwaitingReceipt>(restored().findConflict(f.multisig, f.proposalIndex, action, f.member2))
        }
        assertEquals(marker.action, pendingAction(restored(), target, f.member2))
        assertTrue(restored().notices(f.multisig, f.member1, otherExecutions = true).isEmpty())
        assertTrue(restored().notices(f.vault0, f.member2).isEmpty())
        assertNull(restored().findConflict(f.multisig, U64("9007199254740992"), marker.action, f.member2))
        assertFailsWith<PendingSubmissionPersistenceException> { restored().reserve(marker.copy(action = SignFlowAction.Cancel)) }
        assertFailsWith<IllegalArgumentException> { marker.copy(action = SignFlowAction.Approve) }
        assertFailsWith<IllegalArgumentException> { marker.copy(action = SignFlowAction.Execute) }
        assertFailsWith<IllegalArgumentException> { marker.copy(lastValidBlockHeight = 0) }
    }

    @Test fun olderCallbacksAndStatusChecksCannotEraseOrReplaceANewerAttempt() {
        store.reserve(marker)
        val second = marker.copy(attempt = java.util.UUID.randomUUID().toString())
        assertTrue(restored().clearDispatch(marker))
        restored().reserve(second)
        assertFalse(store.finishDispatch(marker, receipt))
        assertFalse(store.clearDispatch(marker))
        assertFalse(store.finishDispatch(second, receipt.copy(lastValidBlockHeight = 42)))
        assertEquals(second, assertIs<PendingConflict.AwaitingReceipt>(conflict()).dispatch)
        assertTrue(restored().finishDispatch(second, receipt))
        assertFalse(store.clearDispatch(second))
        assertFalse(store.finishDispatch(second, receipt))
        assertEquals(receipt, assertIs<PendingConflict.Valid>(conflict()).submission)
        assertFalse(assertNotNull(disk.getString(key)).contains("walletDispatch"))
        assertEquals(SubmissionNotice.State.Receipt, restored().notices(f.multisig, f.member2).single().state)
        store.clearIfCurrent(receipt.copy(recordedAtMs = 42))
        assertNotNull(conflict())
        store.clearIfCurrent(receipt)
        assertNull(conflict())
    }

    @Test fun mixedLegacyReceiptsAndUnreadableRecordsSurviveAnUnrelatedVote() {
        val old = receipt.copy(index = U64("42"), signer = f.member1, action = SignFlowAction.Execute)
        store.save(old)
        val broken = """{"multisig":"${f.multisig.value}","index":"43","signer":"${f.member1.value}","action":"Reject"}"""
        disk.putString(key, assertNotNull(disk.getString(key)).dropLast(1) + ",$broken]")
        store.reserve(marker)
        assertEquals(listOf(SubmissionNotice.State.NoReceipt), restored().notices(f.multisig, f.member2).map { it.state })
        assertEquals(listOf(SubmissionNotice.State.NoReceipt, SubmissionNotice.State.OtherExecution),
            restored().notices(f.multisig, f.member2, true).map { it.state })
        assertTrue(store.clearDispatch(marker))
        assertTrue(assertNotNull(disk.getString(key)).contains(broken))
        assertEquals(old, restored().loadPendingExecutions(f.multisig, old.index).single())
        assertEquals(SubmissionNotice.State.Unreadable, restored().notices(f.multisig, f.member1).single { it.index == U64("43") }.state)
    }

    @Test fun damageOrWrongNetworkDoesNotBecomeAnOwnerReceiptOrAnExpiryCandidate() {
        store.reserve(marker)
        val canonical = assertNotNull(disk.getString(key))
        for (invalid in listOf(
            canonical.replace(SOLANA_MAINNET, "solana:devnet"),
            canonical.replace(marker.attempt, "missing"),
            canonical.replace("minimumSlot", "absent"),
            canonical.replace("Reject", "Approve"),
            canonical.replace("walletDispatch", "missing"),
        )) {
            disk.putString(key, invalid)
            val conflict = assertIs<PendingConflict.Unreadable>(restored().findConflict(f.multisig, f.proposalIndex,
                if ("Approve" in invalid) SignFlowAction.Approve else marker.action, f.member2))
            assertNull(conflict.signature)
            assertFalse(restored().clearDispatch(marker))
            assertEquals(invalid, disk.getString(key))
            if ("devnet" in invalid) assertTrue(restored().notices(f.multisig, f.member2).isEmpty())
        }
    }

    @Test fun freshWriteReadbackAndActualMarkerWriteAreBothRequired() {
        val dead = object : LinkKeyValueStore by disk {
            override fun putString(key: String, value: String) = Unit
        }
        store.verifyWritable()
        assertFailsWith<PendingSubmissionPersistenceException> { KeyValuePendingSubmissionStore(dead).verifyWritable() }
        assertFailsWith<PendingSubmissionPersistenceException> { KeyValuePendingSubmissionStore(dead).reserve(marker) }
        assertNull(conflict())
        store.reserve(marker)
        store.retainInMemoryFallback(receipt)
        assertEquals(SubmissionNotice.State.MemoryOnly, store.notices(f.multisig, f.member2).single().state)
        assertEquals(SubmissionNotice.State.NoReceipt, restored().notices(f.multisig, f.member2).single().state)
        assertFalse(store.clearDispatch(marker))
        store.clearIfCurrent(receipt)
        assertNull(conflict())
    }
}
