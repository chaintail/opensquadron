package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.BLOCK
import com.opensquadron.app.feature.send.SendStop
import java.math.BigInteger
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Side
import org.junit.Test

class JupiterParityTest {
    private fun sameMessage(row: JsonObject, packet: JupiterPacket) {
        val bytes = row.raw("compact")
        assertContentEquals(bytes, packet.compactMessage())
        assertEquals(row.field("hash"), packet.receipt.digest)
        assertEquals(row.getValue("action").jsonObject.field("account"), packet.contract.position)
        assertEquals("9007199254740993", packet.receipt.index)
        assertEquals(listOf(packet.scope.creator), packet.transaction(BLOCK).requiredSigners)
        assertEquals(listOf(packet.scope.creator, packet.scope.vault), packet.simulation(BLOCK).requiredSigners)
        packet.compactMessage().fill(0)
        assertContentEquals(bytes, packet.compactMessage())
    }

    @Test fun sixFullClosesMatchUnsignedSdkMessagesAndPositionAccounting() = runBlocking<Unit> {
        for (i in 0..5) {
            val bank = PositionBank(i)
            val state = bank.prepare()
            val record = closeRow(i).getValue("record").jsonObject
            val p = state.rows().single()
            val fields = mapOf("symbol" to p.symbol, "account" to p.account.value, "owner" to p.owner.value,
                "sizeBase" to p.sizeBase.value, "notionalUsd" to p.notionalUsd.value,
                "entryPrice" to p.entryPrice.value, "markPrice" to p.markPrice.value,
                "collateralUsd" to p.collateralUsd.value, "unrealizedPnlUsd" to p.unrealizedPnlUsd.value,
                "liquidationPrice" to p.liquidationPrice.value, "health" to p.health.value,
                "leverage" to p.leverage.value, "accruedFeesUsd" to p.accruedFeesUsd!!.value,
                "closeFeeUsd" to p.closeFeeUsd!!.value, "equityUsd" to p.equityUsd!!.value)
            for ((key, observed) in fields) assertEquals(record.field(key), observed, "$i $key")
            assertEquals(if (i % 2 == 0) Side.V_long else Side.V_short, p.side)
            assertEquals(bank.packet.contract.backing.mint, p.collateralMint!!.value)
            assertEquals(p.equityUsd!!.decimal() - p.closeFeeUsd!!.decimal(),
                bank.packet.plan.proceeds(bank.packet.plan.reference).units().toBigDecimal().setScale(
                    (p.equityUsd!!.decimal() - p.closeFeeUsd!!.decimal()).scale()))
            sameMessage(closeRow(i), bank.packet)
        }
    }

    @Test fun threeSolPlansMatchSdkQuotesFeesLiquidationAndUnsignedMessages() = runBlocking<Unit> {
        val bank = PositionBank()
        val state = bank.workflow.snapshot()
        assertEquals("20", state.heldSol.plain())
        assertEquals("0", state.currentRatio!!.plain())
        assertFalse(state.book.mark(JupMarket.USDT).fresh(bank.now))
        val plans = reference.getValue("open").jsonArray
        assertEquals(3, plans.size)
        for (row in plans.map { it.jsonObject }) {
            val quote = row.getValue("quote").jsonObject
            val request = quote.getValue("request").jsonObject
            val inputs = HedgeInputs(row.field("ratioPct").toInt(), row.field("leverage").toInt() * 2)
            val plan = state.hedge(inputs, request.field("maxSlippageBps").toInt(), bank.now)
            assertEquals(request.field("collateralUsd"), plan.margin.units())
            assertEquals(request.field("notionalUsd"), plan.notional.units())
            assertEquals(quote.field("sizeBase"), plan.base.units(18))
            assertEquals(quote.field("expectedPrice"), plan.reference.units())
            assertEquals(quote.field("limitPrice"), plan.limit.units())
            assertEquals(quote.field("feeUsd"), plan.fee.units())
            assertEquals(quote.field("liquidationPrice"), plan.liquidation.units())
            assertEquals(quote.field("carryAprPct"), plan.carryPct.units(9))
            sameMessage(row, JupiterPacket(bank.scope, plan, state.next))
        }
    }

    @Test fun capacityAndAgeLimitsUseSelectedAccountsOnly() = runBlocking<Unit> {
        val bank = PositionBank()
        val s = bank.prepare()
        val window = s.book.mark(JupMarket.SOL)
        assertTrue(window.fresh(window.timestamp + window.life - 1))
        assertFalse(window.fresh(window.timestamp - 1))
        assertFalse(window.fresh(window.timestamp + window.life))
        val inputs = HedgeInputs(50, 4)
        val sol = JupMarket.SOL
        fun stopped(c: CustodyState) = s.copy(book = s.book.copy(custody = s.book.custody + (sol to c)))
        assertEquals(VENUE_PAUSED, assertFailsWith<SendStop> {
            stopped(s.book[sol].copy(allowOpen = false)).hedge(inputs, 50, bank.now)
        }.detail)
        assertFailsWith<SendStop> { stopped(s.book[sol].copy(cap = BigInteger.ONE)).hedge(inputs, 50, bank.now) }
        assertEquals(MARK_STALE, assertFailsWith<SendStop> {
            s.hedge(inputs, 50, window.timestamp + window.life)
        }.detail)
        val min = hedgeSize(5_000_000.toBigInteger(), window, HedgeInputs(100, 2))
        val plus = hedgeSize(15_000_000.toBigInteger(), window, HedgeInputs(100, 2))
        assertEquals("0", min.lots.plain())
        assertEquals("0.02", plus.lots.plain())
        assertEquals(BigInteger.ZERO, plus.margin % 500_000.toBigInteger())
        assertFails { HedgeInputs(0, 2) }
        assertFails { HedgeInputs(10, 7) }
        assertFails { s.hedge(inputs, 101, bank.now) }
    }

    @Test fun sameSideExposureAndUsdtDoNotCreateAnotherRequest() = runBlocking<Unit> {
        val bank = PositionBank(1)
        val state = bank.prepare()
        assertTrue(state.currentRatio!!.signum() > 0)
        assertEquals(PENDING_SHORT, assertFailsWith<SendStop> {
            state.hedge(HedgeInputs(50, 4), 50, bank.now)
        }.detail)
        val unsupported = state.solShort.copy(backing = JupMarket.USDT)
        val row = state.positions.single().copy(contract = unsupported)
        assertEquals(UNSUPPORTED_COLLATERAL, assertFailsWith<SendStop> {
            state.copy(positions = listOf(row)).close(unsupported, 50, bank.now)
        }.detail)
        val s = JupMarket.SOL
        val paused = state.book.copy(custody = state.book.custody + (s to state.book[s].copy(allowClose = false)))
        assertEquals(VENUE_PAUSED, assertFailsWith<SendStop> {
            state.copy(book = paused).close(state.solShort, 50, bank.now)
        }.detail)
        bank.addPosition(0)
        assertEquals("0", bank.workflow.snapshot().currentRatio!!.plain())
    }

    @Test fun corruptedCustodyOraclePositionAndPoolStopBeforeAnyWalletRequest() = runBlocking<Unit> {
        val good = PositionBank(1)
        val state = good.prepare()
        val sol = JupMarket.SOL
        val c = sol.custody
        val feed = state.book[sol].oracle
        val p = state.solShort.position
        for ((key, offset) in listOf(c to 0, c to 8, c to 40, c to 104, c to 105,
            feed to 0, feed to 8, p to 0, p to 8, p to 40, p to 72, p to 104, p to 152, p to 209,
            JUP_POOL to 0, JUP_POOL to 11)) {
            val bank = PositionBank(1)
            bank.change(key) { it[offset] = (it[offset].toInt() xor 255).toByte() }
            assertFails("$key $offset") { bank.workflow.snapshot() }
            assertEquals(0, bank.calls)
        }
        val record = good.store.getValue(c)!!
        good.store[c] = record.copy(owner = Address(good.scope.creator))
        assertFails { good.workflow.snapshot() }
        good.store[c] = record.copy(executable = true)
        assertFails { good.workflow.snapshot() }
        good.store[c] = record.copy(dataB64 = "AQ==")
        assertFails { good.workflow.snapshot() }
    }

    @Test fun slippageRoundsInsideTheBoundAndCannotBeReplacedAfterReview() = runBlocking<Unit> {
        val ref = 1_000_001.toBigInteger()
        assertEquals(995_001.toBigInteger(), limitPrice(ref, 50, false))
        assertEquals(1_005_001.toBigInteger(), limitPrice(ref, 50, true))
        val bank = PositionBank()
        val state = bank.prepare()
        val original = bank.packet.plan
        assertFails { original.copy(limit = original.limit - BigInteger.ONE) }
        val changed = original.copy(margin = original.margin + BigInteger.ONE)
        assertEquals(JUP_CHANGED, assertFailsWith<SendStop> { bank.workflow.preview(state, changed) }.detail)
        val shifted = original.reference + original.reference / 10.toBigInteger()
        val moved = original.copy(reference = shifted, limit = limitPrice(shifted, 50, false))
        assertEquals(ORDER_MOVED, assertFailsWith<SendStop> { original.checkCurrent(moved) }.detail)
        assertEquals(ORDER_MOVED, assertFailsWith<SendStop> {
            original.checkCurrent(original.copy(fee = original.fee + BigInteger.ONE))
        }.detail)
        assertEquals(0, bank.calls)
    }
}
