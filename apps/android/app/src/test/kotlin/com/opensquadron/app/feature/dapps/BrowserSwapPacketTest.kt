package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.swap.SeparateSwap
import com.opensquadron.app.feature.swap.SwapBank
import com.opensquadron.app.feature.swap.SwapResult
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Test

class BrowserSwapPacketTest {
    @Test fun sixBuildsKeepTheExactInstructionMessageAndUseOnlyANativeProposal() = runBlocking<Unit> {
        for (name in listOf("direct-1dex", "direct-1dex-reverse", "direct-byreal", "routed", "routed-reverse", "all")) {
            val f = SwapBank(name)
            val raw = f.packet()
            val imported = f.parseRequest(raw)
            assertEquals(fingerprint(raw), imported.requestId)
            raw.fill(0)
            assertEquals(f.p.digest, imported.messageDigest)
            assertEquals(f.order.amount, imported.order.amount)
            assertEquals(f.order.source, imported.order.source)
            assertEquals(f.order.destination, imported.order.destination)
            assertEquals(f.quote.minimum, imported.minimum)
            assertEquals(f.quote.outRaw, imported.out)
            assertEquals(f.quote.path, imported.path)
            assertFalse(imported.separateOnly)
            assertEquals(0, f.requests)
            val ready = imported.preview(f.workflow())
            assertTrue(imported.matches(ready))
            assertContentEquals(f.plan.compactMessage(), ready.state.proposal.compactMessage())
            assertEquals(0, f.walletCalls)
            val result = assertIs<SwapResult.Created>(f.workflow().submit(ready))
            assertEquals(f.p, result.attempt.proposal)
            assertEquals(1, f.releases)
            assertEquals(1, f.sent)
            assertEquals(6, f.simulations)
        }
    }

    @Test fun legacyAndVersionedPacketsShareAnIntentEvenWithDifferentBlockhashesAndLookups() = runBlocking<Unit> {
        val f = SwapBank()
        val first = f.parseRequest()
        val second = f.parseRequest(f.packet(block = BrowserFixtures.key(54)))
        val legacy = f.parseRequest(SolanaWire.legacy(f.scope.vault, f.base.hash.hash, f.quote.instructions()).wire)
        assertEquals(first.intentId, second.intentId)
        assertEquals(first.intentId, legacy.intentId)
        assertNotEquals(first.requestId, second.requestId)
        assertNotEquals(first.requestId, legacy.requestId)
        assertNotEquals(first.messageDigest, legacy.messageDigest)
    }

    @Test fun reorderingMissingChangingAndDuplicateTableKeysStopBeforeWallet() = runBlocking<Unit> {
        val f = SwapBank("all")
        val raw = f.packet()
        val address = f.vault.address
        assertFails { BrowserPacket.read(raw, address) }
        assertFails { BrowserPacket.read(raw, address) { f.tables.reversed() } }
        assertFails { BrowserPacket.read(raw, address) { f.tables.drop(1) } }
        assertFails {
            BrowserPacket.read(raw, address) {
                f.tables.map { t -> AddressLookupTable(t.key, List(t.addresses.size) { f.scope.vault }) }
            }
        }
        val table = f.tables.first()
        val account = assertNotNull(f.rows[table.key])
        val unauthenticated = Base64.getDecoder().decode(account.dataB64)
        unauthenticated[4] = 0
        f.rows[table.key] = account.copy(dataB64 = Base64.getEncoder().encodeToString(unauthenticated))
        assertFails { f.parseRequest() }
        assertEquals(0, f.walletCalls)
    }

    @Test fun feeInstructionsAreOnlyAnEditableAlternativeNeverASiteFulfillment() = runBlocking<Unit> {
        val f = SwapBank()
        fun budget(vararg bytes: Byte) = TransactionInstruction(
            "ComputeBudget111111111111111111111111111111", emptyList(), bytes)
        val limit = budget(2, 64, 66, 15, 0)
        val price = budget(3, 1, 0, 0, 0, 0, 0, 0, 0)
        val body = f.quote.instructions()
        val request = f.parseRequest(f.packet(listOf(limit, price) + body))
        assertTrue(request.separateOnly)
        assertFails { request.preview(f.workflow()) }
        assertEquals(0, f.requests)
        val separate = SeparateSwap("jup.ag", request)
        assertEquals("2", separate.initial(f.scope)?.amount)
        assertEquals(f.order.sell.mint, separate.initial(f.scope)?.sell)
        assertEquals(50, separate.initial(f.scope)?.slippage)
        assertNull(separate.initial(f.scope.copy(vaultIndex = 1)))
        for (bad in listOf(listOf(limit, limit) + body, body + price,
                listOf(budget(2, 0, 0, 0, 0)) + body, listOf(budget(1, 0)) + body)) {
            assertFails { f.parseRequest(f.packet(bad)) }
        }
        assertEquals(0, f.walletCalls)
    }

    @Test fun anUnrelatedReferralKeyCannotBeSilentlyReplacedByTheFreshBuild() = runBlocking<Unit> {
        val f = SwapBank()
        val body = f.quote.instructions()
        val changed = body.map { ix ->
            if (ix.programId != JupiterSwap.PROGRAM) ix else {
                val keys = ix.accounts.toMutableList()
                keys[20] = keys[20].copy(pubkey = BrowserFixtures.key(78))
                TransactionInstruction(ix.programId, keys, ix.data)
            }
        }
        val request = f.parseRequest(f.packet(changed))
        assertNotEquals(f.p.digest, request.messageDigest)
        assertFails { request.preview(f.workflow()) }
        assertEquals(1, f.requests)
        assertEquals(0, f.simulations)
        assertEquals(0, f.releases)
    }

    @Test fun noExtraProgramsFeesOrPrivilegePromotionSurviveReconstruction() = runBlocking<Unit> {
        val f = SwapBank()
        val body = f.quote.instructions()
        val jup = body.single { it.programId == JupiterSwap.PROGRAM }
        fun changed(adapter: TransactionInstruction) = f.packet(body.map { if (it == jup) adapter else it })
        val extra = CreateBuilder.solTransfer(f.scope.vault, BrowserFixtures.key(98), "1")
        for (bad in listOf(body + extra, listOf(extra) + body, body + jup, body.dropLast(1), body.drop(1))) {
            assertFails { f.parseRequest(f.packet(bad)) }
        }
        for (at in listOf(0, 24, 25, 26, 27, 28, 29, 30, 31, 34, 35, 38)) {
            val data = jup.data.apply { this[at] = (this[at].toInt() xor 4).toByte() }
            val instruction = TransactionInstruction(jup.programId, jup.accounts, data)
            assertFails { f.parseRequest(changed(instruction)) }
        }
        val keys = jup.accounts.toMutableList()
        keys[3] = keys[3].copy(isWritable = true)
        assertFails { f.parseRequest(changed(TransactionInstruction(jup.programId, keys, jup.data))) }
        val raw = f.packet()
        assertFails { f.parseRequest(raw.copyOf().also { it[1] = 1 }) }
        assertFails { f.parseRequest(raw + 0.toByte()) }
        assertFails { f.parseRequest(raw.copyOf(raw.lastIndex)) }
        assertFails { f.parseRequest(raw.copyOf(1233)) }
        assertFails { BrowserPacket.read(raw, BrowserFixtures.choices.last().address) { f.tables } }
        assertEquals(0, f.walletCalls)
    }
}
