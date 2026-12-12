package com.opensquadron.app.feature.activity

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.live.ExecutionCursor
import com.opensquadron.app.data.live.ExecutionPage
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

class ExecutionReaderTest {
    private val h = ActivityHarness()
    private val key = h.scope.squadron

    private fun page(cursor: ExecutionCursor? = null, size: Int = 2): ExecutionPage {
        val read = h.chain.loadExecutions(key, cursor, size)
        assertIs<RepositoryResult.Success<ExecutionPage>>(read)
        return read.value
    }

    @Test fun startupChecksMainnetAndBothRostersBeforeReturningAnEmptyPage() {
        val empty = page()
        assertEquals("0", empty.highest.value)
        assertNull(empty.next)
        assertEquals(0, empty.scanned)
        assertEquals(0, empty.absent)
        assertTrue(empty.entries.isEmpty())
        assertTrue(empty.read.match)
        for (url in listOf(h.pair.primary, h.pair.secondary)) {
            assertEquals(listOf("getGenesisHash", "getMultipleAccounts"), h.calls.filter { it.second == url }.map { it.first })
        }
    }

    @Test fun closedPageDoesNotStopNoncontiguousHistoryAndOtherStatusesStayOut() {
        h.number("7")
        h.pair("5", 1_750_000_000)
        h.pair("4", executed = false)
        h.pair("3")
        h.records.remove(SquadsPda.transaction(key.value, "3").pubkey)
        h.pair("1", 1_800_000_000)
        val closed = page()
        assertEquals(2, closed.absent)
        assertEquals("5", closed.next?.next?.value)
        var window = ActivityWindow(h.scope).append(closed)
        val mixed = page(closed.next)
        assertEquals(1, mixed.otherStatuses)
        assertEquals(ProposalStatus.V_executed, mixed.entries.single().status)
        assertEquals(1_750_000_000_000L, mixed.entries.single().statusAt)
        window = window.append(mixed)
        val partial = page(mixed.next)
        assertEquals(listOf(U64("3")), partial.incomplete)
        window = window.append(partial)
        val oldest = page(partial.next)
        window = window.append(oldest)
        assertFalse(window.more)
        assertEquals(7, window.scanned)
        assertEquals(3, window.absent)
        assertEquals(listOf("1", "5"), window.rows.map { it.proposal?.index?.value })
        assertTrue("3 absent or closed" in window.coverage())
    }

    @Test fun fixedCeilingIgnoresNewNumbersUntilExplicitRefresh() = runBlocking<Unit> {
        h.number("21")
        h.pair("21")
        h.pair("1", 1_830_000_000)
        val first = h.device.load(ActivityWindow(h.scope))
        assertEquals("1", first.nextExecution?.next?.value)
        h.number("22")
        h.pair("22", 1_900_000_000)
        val second = h.device.load(first)
        assertEquals("21", second.highest?.value)
        assertEquals(listOf("1", "21"), second.rows.map { it.proposal?.index?.value })
        val refreshed = h.device.load(ActivityWindow(h.scope))
        assertEquals("22", refreshed.rows.first().proposal?.index?.value)
        assertEquals(0, h.f.walletCalls)
    }

    @Test fun highestUnsignedIndexAndTiesUseAll64Bits() {
        val max = "18446744073709551615"
        val lower = "18446744073709551614"
        h.number(max)
        h.pair(max)
        h.pair(lower)
        val first = page()
        assertEquals(listOf(max, lower), first.entries.map { it.index.value })
        assertEquals("18446744073709551613", first.next?.next?.value)
        assertEquals(max, ActivityWindow(h.scope).append(first).rows.first().proposal?.index?.value)
    }

    @Test fun cursorNeverMovesToAnotherSquadronProviderCommitmentOrOlderSlot() {
        h.number("3")
        val next = assertNotNull(page().next)
        for (cursor in listOf(
            next.copy(multisig = h.f.actor), next.copy(providers = next.providers.reversed()),
            next.copy(commitment = "confirmed"), next.copy(next = U64("4")), next.copy(minSlot = h.slot + 1),
        )) assertFalse(h.chain.loadExecutions(key, cursor) is RepositoryResult.Success)
        h.number("2")
        assertFalse(h.chain.loadExecutions(key, next) is RepositoryResult.Success)
        assertFalse(h.chain.loadExecutions(key, pageSize = 50) is RepositoryResult.Success)
    }

    @Test fun wrongClusterAndDisagreeingDataAreHardFailures() {
        h.genesis = "wrong-network"
        assertFalse(h.chain.loadExecutions(key) is RepositoryResult.Success)
        assertFalse(h.calls.any { it.first == "getMultipleAccounts" })
        h.genesis = com.opensquadron.app.feature.send.MAINNET_GENESIS
        h.number("1")
        h.pair("1")
        val proposal = SquadsPda.proposal(key.value, "1").pubkey
        h.mutation = { host, row ->
            if (host == h.pair.secondary && row.address.value == proposal) row.editBytes { it.putLong(49, 99) } else row
        }
        assertIs<RepositoryResult.EndpointMismatch>(h.chain.loadExecutions(key))
    }

    @Test fun identicalInvalidDescriptorsNeverPassAsExecutions() {
        h.number("1")
        h.pair("1")
        val proposal = SquadsPda.proposal(key.value, "1").pubkey
        val transaction = SquadsPda.transaction(key.value, "1").pubkey
        for ((address, position) in listOf(key.value to 127, proposal to 57, transaction to 80, proposal to 40, transaction to 72)) {
            h.mutation = { _, row ->
                if (row.address.value == address) row.editBytes {
                    it.put(position, (it.get(position).toInt() xor 1).toByte())
                } else row
            }
            val result = h.chain.loadExecutions(key)
            assertFalse(result is RepositoryResult.Success && result.value.entries.isNotEmpty(), "$address · $position")
        }
        h.mutation = { _, row -> if (row.address.value == proposal) row.copy(owner = Address(h.f.payee)) else row }
        assertFalse(h.chain.loadExecutions(key) is RepositoryResult.Success)
    }
}
