package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.members.GovernanceAttempt
import com.opensquadron.app.feature.members.GovernanceFixture
import com.opensquadron.app.feature.members.GovernanceWorkflow
import com.opensquadron.app.feature.members.RECEIPT_OWNER
import com.opensquadron.app.feature.send.PendingTransfer
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferFixture
import com.opensquadron.app.feature.send.TransferWorkflow
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking
import org.junit.Test

class SwapReservationTest {
    @Test fun swapReservationInterruptsBothSendAndSettingsBeforeWallet() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val t = f.transfer
        var pending = false
        val send = TransferWorkflow(t, t, t, t, { true }, { t.now }, pendingSwap = { pending })
        val settings = GovernanceWorkflow(f, f, f, f, { true }, now = { f.now }, pendingSwap = { pending })
        val plan = f.config()
        val transferReview = send.preview(t.draft, t.hash.slot)
        val configReview = settings.preview(plan)
        pending = true
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> { send.submit(transferReview) }.detail)
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> { settings.submit(configReview) }.detail)
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> { send.preview(t.draft, t.hash.slot) }.detail)
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> { settings.preview(plan) }.detail)
        assertEquals(0, f.walletCalls + t.walletCalls)
    }

    @Test fun disconnectedTransferOwnerCannotRetireAnExpiredReceipt() = runBlocking<Unit> {
        val t = TransferFixture()
        val record = PendingTransfer(t.p, t.hash.expires, t.hash.slot, t.price)
        t.expired = true
        t.journal = record
        t.active = false
        assertFailsWith<SendStop> { t.workflow().reconcile(record) }
        assertEquals(record, t.journal)
    }

    @Test fun settingsExpiryRequiresTheOriginalWalletAtStartAndCompletion() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val review = f.workflow().preview(f.config())
        val record = GovernanceAttempt.new(review, f.hash.slot)
        f.journal = record
        f.expired = true
        for (permitted in listOf(0, 1)) {
            var checks = 0
            val settings = GovernanceWorkflow(f, f, f, f, { true }, now = { f.now },
                ownsReceipt = { checks++ < permitted })
            assertEquals(RECEIPT_OWNER, assertFailsWith<SendStop> { settings.reconcile(record) }.detail)
            assertEquals(record, f.journal)
        }
    }
}
