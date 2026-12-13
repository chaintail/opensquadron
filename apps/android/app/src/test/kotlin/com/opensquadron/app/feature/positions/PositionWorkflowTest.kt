package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.members.CONFIG_PENDING
import com.opensquadron.app.feature.members.GovernanceFixture
import com.opensquadron.app.feature.members.GovernanceWorkflow
import com.opensquadron.app.feature.members.SEND_PENDING
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferWorkflow
import com.opensquadron.app.feature.swap.POSITION_PENDING
import com.opensquadron.app.feature.swap.PendingSwap
import com.opensquadron.app.feature.swap.SWAP_PENDING
import com.opensquadron.app.feature.swap.SwapBank
import com.opensquadron.app.feature.swap.SwapResult
import com.opensquadron.app.feature.swap.SwapWorkflow
import java.math.BigInteger
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import org.junit.Test

class PositionWorkflowTest {
    @Test fun fullCloseAndShortOnlyProposeAfterBothAccountsAndSimulationsAreRechecked() = runBlocking<Unit> {
        for (close in listOf(0, 1, 2, 5, null)) {
            val f = PositionBank(close)
            val review = f.preview()
            assertEquals(0, f.calls)
            assertEquals(5_000.toBigInteger(), review.cost.fee)
            assertEquals(7_000_000.toBigInteger(), review.cost.proposalRent)
            assertEquals((if (close == null) 5_839_280 else 4_639_280).toBigInteger(), review.cost.tokenRent)
            assertEquals(if (close == null) 60L else 90L, f.workflow.remaining(review))
            val result = assertIs<SwapResult.Created>(f.workflow.submit(review))
            assertTrue(result.confirmedSignature)
            assertEquals(f.packet.receipt, result.attempt.proposal)
            assertEquals(1, f.calls)
            assertEquals(1, f.releases)
            assertEquals(1, f.sent)
            assertEquals(4, f.innerCount)
            assertEquals(f.innerCount, f.outerCount)
            assertNull(f.journal)
            assertFailsWith<SendStop> { f.workflow.submit(review) }
            assertEquals(1, f.sent)
        }
    }

    @Test fun uncertainWriteSurvivesRestartAndMatchesTheWholeStoredMessageWithoutResending() = runBlocking<Unit> {
        val f = PositionBank(1)
        val review = f.preview()
        f.sendError = true
        val pending = assertIs<SwapResult.Pending>(f.workflow.submit(review)).attempt
        assertNotNull(pending.signature)
        val data = pending.encode()
        assertTrue(!data.contains(f.base.hash.hash))
        assertFails { PendingSwap.decode(data.dropLast(2), f.scope.multisig.value) }
        val recovered = PositionBank(1)
        recovered.prepare()
        recovered.journal = PendingSwap.decode(data, f.scope.multisig.value)
        assertEquals(pending, recovered.workflow.pending())
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { recovered.preview() }.detail)
        recovered.store.putAll(recovered.base.proposalRows())
        assertFailsWith<SendStop> { recovered.workflow.reconcile(pending) }
        assertEquals(pending, recovered.journal)
        recovered.store.putAll(recovered.settled())
        val matched = assertIs<SwapResult.Created>(recovered.workflow.reconcile(pending))
        assertEquals(pending, matched.attempt)
        assertNull(recovered.journal)
        assertEquals(1, f.sent)
        assertEquals(0, recovered.sent + recovered.calls)
    }

    @Test fun partialReceiptOrWrongOwnerCannotReleaseAReservedProposal() = runBlocking<Unit> {
        val f = PositionBank()
        val review = f.preview()
        f.afterWrite = { f.base.active = false }
        assertFailsWith<SendStop> { f.workflow.submit(review) }
        val signed = assertNotNull(f.journal)
        assertNotNull(signed.signature)
        assertFailsWith<SendStop> { f.workflow.reconcile(signed) }
        assertEquals(signed, f.journal)
        assertEquals(0, f.sent)
        f.base.active = true
        f.store.putAll(f.settled())
        assertIs<SwapResult.Created>(f.workflow.reconcile(signed))
        assertNull(f.journal)
        assertEquals(0, f.sent)
    }

    @Test fun neverSignsThroughAnotherProposalOrKeeperRequest() = runBlocking<Unit> {
        val f = PositionBank(3)
        val state = f.prepare()
        f.pendingRequest = true
        val conflict = f.workflow.conflict(state, f.packet.contract)
        assertEquals(f.packet.request, conflict?.request)
        assertFailsWith<SendStop> { f.workflow.preview(state, f.packet.plan) }
        f.pendingRequest = false
        f.disabled = true
        assertFailsWith<SendStop> { f.workflow.preview(state, f.packet.plan) }
        f.disabled = false
        f.store.putAll(f.settled())
        f.proposal = f.store[f.packet.receipt.proposalAddress]
        val next = f.workflow.snapshot()
        val blocked = f.workflow.conflict(next, f.packet.contract)
        assertEquals(f.packet.index, blocked?.index)
        assertNull(f.workflow.conflict(next, next.solShort))
        assertEquals(0, f.calls)
    }

    @Test fun reviewStopsOnPermissionWrongClusterInsufficientFundsAndChangedProposalIndex() = runBlocking<Unit> {
        val unauthorized = PositionBank()
        unauthorized.store[unauthorized.scope.multisig.value] = unauthorized.base.roster(false, 2)
        assertEquals(NO_PROPOSER, assertFailsWith<SendStop> { unauthorized.preview() }.detail)
        val f = PositionBank()
        f.base.networkChanged = true
        assertFailsWith<SendStop> { f.preview() }
        f.base.networkChanged = false
        val state = f.prepare()
        val token = f.packet.vaultToken
        f.store[token] = f.token(token, f.scope.vault, JupMarket.USD_COIN, 1)
        assertEquals(USDC_LIMIT, assertFailsWith<SendStop> { f.preview() }.detail)
        f.store[token] = state.pinned[token]
        val review = f.preview()
        f.store[f.scope.multisig.value] = f.base.roster(true)
        assertFailsWith<SendStop> { f.workflow.submit(review) }
        assertEquals(0, f.calls + unauthorized.calls)
    }

    @Test fun onlyExactPendingRequestsAndTokenTransfersPassBothSimulations() = runBlocking<Unit> {
        val f = PositionBank()
        val state = f.prepare()
        val p = f.packet
        for (mutation in listOf("market", "amount", "price", "bump", "escrow", "rent", "payer", "position", "debit")) {
            f.innerFault = { response ->
                when (mutation) {
                    "market", "amount", "price", "bump" -> {
                        val i = mapOf("market" to 72, "amount" to 184, "price" to 204).getOrDefault(mutation, -1)
                        response[p.request] = response.getValue(p.request).edit {
                            val offset = if (i < 0) it.size - 2 else i
                            it[offset] = (it[offset].toInt() xor 1).toByte()
                        }
                    }
                    "escrow" -> response[p.escrow] = f.token(p.escrow, p.request, JupMarket.USD_COIN, 1)
                    "rent" -> response[p.request] = response.getValue(p.request).copy(lamports = U64("1"))
                    "payer" -> response[f.scope.creator] = f.base.account(f.scope.creator, 900_000L)
                    "position" -> response[p.contract.position] = response.getValue(p.contract.position)
                        .copy(owner = Address(f.scope.creator))
                    "debit" -> response[p.vaultToken] = f.token(p.vaultToken, f.scope.vault, JupMarket.USD_COIN, 3)
                }
            }
            assertFailsWith<SendStop>(mutation) { f.workflow.preview(state, p.plan) }
        }
        f.innerFault = {}
        f.outerFault = { it.putAll(f.base.proposalRows()) }
        assertFailsWith<SendStop> { f.workflow.preview(state, p.plan) }
        f.outerFault = { it[p.receipt.proposalAddress] = it.getValue(p.receipt.proposalAddress).copy(lamports = U64("0")) }
        assertFailsWith<SendStop> { f.workflow.preview(state, p.plan) }
        assertEquals(0, f.calls)
    }

    @Test fun reauthorizationCannotReleaseStaleOrChangedRequests() = runBlocking<Unit> {
        for (fault in listOf("expired", "cluster", "position", "oracle", "pending", "busy")) {
            val f = PositionBank(1)
            val review = f.preview()
            f.beforeAuth = {
                when (fault) {
                    "expired" -> f.elapsed += 90_000
                    "cluster" -> f.base.networkChanged = true
                    "position" -> f.change(f.packet.contract.position) { it[161] = 1 }
                    "oracle" -> f.now += 70_000
                    "pending" -> f.pendingRequest = true
                    "busy" -> f.busy = true
                }
            }
            assertIs<SwapResult.Stopped>(f.workflow.submit(review))
            assertEquals(0, f.sent + f.releases)
            assertNull(f.journal)
        }
    }

    @Test fun faultsAfterWalletAndFabricatedAuthorizationNeverBroadcast() = runBlocking<Unit> {
        for (fault in listOf("sig", "auth", "provider", "expired", "slot", "extraFee", "lookup", "unsettled")) {
            val f = PositionBank()
            val review = f.preview()
            f.corruptSig = fault == "sig"
            f.skipAuth = fault == "auth"
            f.afterSign = {
                when (fault) {
                    "provider" -> f.base.networkChanged = true
                    "expired" -> f.elapsed += 60_000
                    "slot" -> f.base.validBlock = false
                    "extraFee" -> f.innerFault = { it[f.scope.creator] = f.base.account(f.scope.creator, 100) }
                    "lookup" -> f.disabled = true
                    "unsettled" -> f.pendingRequest = true
                }
            }
            assertFails(fault) { f.workflow.submit(review) }
            assertEquals(0, f.sent)
            assertNull(f.journal)
        }
    }

    @Test fun anAlteredReviewCannotIncreaseMarginAndCannotEscapeOnClockRollback() = runBlocking<Unit> {
        val f = PositionBank()
        val original = f.preview()
        val altered = original.plan.copy(margin = original.plan.margin + BigInteger.ONE)
        val fabricated = PositionReview(JupiterPacket(f.scope, altered, f.packet.index), original.snapshot,
            original.block, original.cost, original.started, original.observed, original.source)
        assertEquals(JUP_CHANGED, assertFailsWith<SendStop> { f.workflow.submit(fabricated) }.detail)
        f.now--
        assertEquals(0L, f.workflow.remaining(original))
        assertFailsWith<SendStop> { f.workflow.submit(original) }
        assertEquals(0, f.calls)
    }

    @Test fun outstandingPositionBlocksSendsSettingsAndSwapsInBothDirections() = runBlocking<Unit> {
        val f = PositionBank()
        val review = f.preview()
        for (other in listOf(CONFIG_PENDING, SEND_PENDING, SWAP_PENDING)) {
            f.other = other
            assertEquals(other, assertFailsWith<SendStop> { f.preview() }.detail)
            assertEquals(other, assertFailsWith<SendStop> { f.workflow.submit(review) }.detail)
        }
        val g = GovernanceFixture()
        val t = g.transfer
        val s = SwapBank()
        var pending = false
        val transfer = TransferWorkflow(t, t, t, t, { true }, { t.now }, pendingPosition = { pending })
        val config = GovernanceWorkflow(g, g, g, g, { true }, now = { g.now }, pendingPosition = { pending })
        val swap = SwapWorkflow(s.scope, s, s, s, s, s, { true }, now = { s.base.now }, pendingPosition = { pending })
        val a = transfer.preview(t.draft, t.hash.slot)
        val b = config.preview(g.config())
        val c = swap.preview(s.quote, s.base.hash.slot)
        pending = true
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { transfer.submit(a) }.detail)
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { config.submit(b) }.detail)
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { swap.submit(c) }.detail)
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { transfer.preview(t.draft, t.hash.slot) }.detail)
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { config.preview(g.config()) }.detail)
        assertEquals(POSITION_PENDING, assertFailsWith<SendStop> { swap.preview(s.quote, s.base.hash.slot) }.detail)
        assertEquals(0, f.calls + t.walletCalls + s.walletCalls + g.walletCalls)
    }
}
