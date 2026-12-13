package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.SourceState
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import org.junit.Test

class HoldingsControlTest {
    @Test fun splitBalanceStillBuildsOnlyFromTheAssociatedFour() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000, frozen = true)
        assertTrue(f.creator in f.identity().initiators)
        val vault = f.vaults()
        val total = vault.items.single { it.mint == USDC }
        assertEquals("12000000", total.raw)
        assertTrue(total.frozen)
        assertTrue(vault.incompleteVaults.isEmpty())
        val send = f.send(vault)
        val source = send.assets.single { it.mint == USDC }
        assertEquals("4000000", source.raw)
        assertFalse(source.frozen)
        assertFalse(send.missing)
        val parts = send.sources.getValue(USDC)
        assertEquals(SourceState.Available, parts.state)
        assertEquals("8000000", parts.frozenSeparate.toString())
        assertFailsWith<SendStop> { parseAmount("4.000001", source) }
        val draft = formDraft(f.scope, source, "2", f.recipient.value, "")
        val state = f.rpc.transferState(draft, send.minSlot)
        assertEquals("2000000", state.proposal.amountRaw)
        assertEquals(f.ata, state.proposal.sources.values.single())
        assertTrue(f.requests.takeLastPair().all { f.other !in it.keys && f.ata in it.keys })
    }

    @Test fun separateBalanceAloneDoesNotBecomeAnAssociatedSource() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.other, 8_000_000)
        val vault = f.vaults()
        val total = vault.items.single { it.mint == USDC }
        assertEquals("8000000", total.raw)
        assertFalse(total.frozen)
        val send = f.send(vault)
        assertTrue(send.assets.none { it.mint == USDC })
        assertFalse(send.missing)
        assertEquals(SourceState.Missing, send.sources.getValue(USDC).state)
    }

    private fun Collection<HoldingsFixture.Read>.takeLastPair() = toList().takeLast(2)
}
