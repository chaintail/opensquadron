package com.opensquadron.app.data.live

import com.opensquadron.app.data.api.*
import com.opensquadron.app.feature.activity.ActivityHarness
import com.opensquadron.app.feature.activity.editBytes
import com.opensquadron.app.feature.proposals.*
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

class ProposalPageReaderTest {
    private val h = ActivityHarness()
    private val key = h.scope.squadron
    private fun page(cursor: ProposalCursor? = null): ProposalPage =
        assertIs<RepositoryResult.Success<ProposalPage>>(h.chain.loadProposalPage(key, cursor)).value

    @Test fun noTransactionsStillNeedsMatchingMainnetAndHeaderEvidence() {
        val first = page()
        assertEquals(U64("0"), first.upper)
        assertNull(first.next)
        assertEquals(0, first.scanned)
        assertEquals(h.slot, first.header.receipt.slot)
        for (endpoint in listOf(h.pair.primary, h.pair.secondary)) {
            assertEquals(listOf("getGenesisHash", "getMultipleAccounts"), h.calls.filter { it.second == endpoint }.map { it.first })
        }
        h.genesis = "unrelated-cluster"
        assertFalse(h.chain.loadProposalPage(key) is RepositoryResult.Success)
    }

    @Test fun theFirstOpenVoteRemainsReachableWithFortyNineFiftyAndFiftyOneAccounts() {
        for (number in 1..51) h.pair(number.toString(), executed = number != 1)
        for (high in listOf(49, 50, 51)) {
            h.number(high.toString())
            val first = page()
            assertEquals(minOf(high, 50), first.scanned)
            assertEquals(high == 51, first.next != null)
            val all = first.entries + first.next?.let { page(it).entries }.orEmpty()
            assertEquals((high downTo 1).map { it.toString() }, all.map { it.index.value })
            assertEquals("1", all.single { it.isOpen() }.index.value)
            assertTrue(all.all { it.hasPair() })
        }
        assertFalse(h.calls.any { it.first == "getProgramAccounts" })
    }

    @Test fun sparseRangesPastTheLegacyThousandLimitContinueAcrossEntirelyClosedPages() {
        h.pair("1", executed = false)
        for (high in listOf(999, 1000, 1001)) {
            h.number(high.toString())
            var count = 0
            var calls = 0
            var cursor: ProposalCursor? = null
            do {
                val current = page(cursor)
                calls++
                assertEquals((high - count).toString(), current.upper.value)
                count += current.scanned
                assertTrue(current.scanned in 1..50)
                assertTrue(current.incomplete.isEmpty())
                if (count < high) {
                    assertEquals(current.scanned, current.absent)
                    assertTrue(current.entries.isEmpty())
                } else assertEquals("1", current.entries.single().index.value)
                cursor = current.next
                assertTrue(calls <= 21)
            } while (cursor != null)
            assertEquals((high + 49) / 50, calls)
            assertEquals(high, count)
        }
    }

    @Test fun fullUnsignedHighWaterAndSmallRpcBatchesKeepExactAdjacentWindows() {
        val high = "18446744073709551615"
        h.number(high)
        h.pair(high, executed = false)
        h.pair("18446744073709551612")
        val chain = VerifiedChainReader(SolanaRpc(h.pair.primary, h.pair.secondary, h.transport),
            maxProposals = 3, maxVerifiedAccountsPerBatch = 3)
        val first = assertIs<RepositoryResult.Success<ProposalPage>>(chain.loadProposalPage(key)).value
        assertEquals(high, first.entries.single().index.value)
        assertEquals("18446744073709551612", first.next?.next?.value)
        val second = assertIs<RepositoryResult.Success<ProposalPage>>(chain.loadProposalPage(key, first.next)).value
        assertEquals(first.next?.next, second.entries.single().index)
        assertEquals("18446744073709551609", second.next?.next?.value)
        val queue = ProposalQueue(key, h.f.actor).acceptPage(first, false).acceptPage(second, true)
        assertEquals("Checked #18446744073709551610 through #18446744073709551615.", queue.range?.scope)
    }

    @Test fun allOrphansRemainExplicitEvenWithNoEarlierPage() {
        h.number("4")
        for (n in listOf("1", "3", "4")) h.pair(n)
        h.records.remove(SquadsPda.proposal(key.value, "4").pubkey)
        h.records.remove(SquadsPda.transaction(key.value, "3").pubkey)
        val result = page()
        assertNull(result.next)
        assertEquals(1, result.absent)
        assertEquals(listOf(U64("4"), U64("3")), result.incomplete)
        assertEquals("1", result.entries.single().index.value)
        val queue = ProposalQueue(key, h.f.actor).acceptPage(result, false)
        assertTrue(queue.partial)
        assertFalse(queue.canLoadEarlier)
    }

    @Test fun aDirectOldProposalUsesOnePairReadWithoutFetchingHistory() = runBlocking {
        h.number("1001")
        h.pair("1", executed = false)
        val live = LiveRepositories(LiveDataConfig(h.pair.primary, h.pair.secondary), h.transport).repositories
        assertIs<PagedProposalRepository>(live.proposals)
        val view = assertIs<RepositoryResult.Success<ProposalView>>(live.proposals.get(key, U64("1"))).value
        assertEquals(U64("1"), view.index)
        assertTrue(view.isOpen())
        assertEquals(listOf("getMultipleAccounts", "getMultipleAccounts"), h.calls.map { it.first })
        assertEquals(setOf(h.pair.primary, h.pair.secondary), h.calls.map { it.second }.toSet())
    }

    @Test fun changedSlotsProvidersHeaderScopesAndBadDescriptorsCannotJoinTheWalk() {
        h.number("51")
        h.pair("1")
        val cursor = assertNotNull(page().next)
        for (invalid in listOf(cursor.copy(multisig = h.f.actor), cursor.copy(providers = cursor.providers.reversed()),
            cursor.copy(commitment = "confirmed"), cursor.copy(next = U64("52")), cursor.copy(minSlot = h.slot + 1),
            cursor.copy(headerHash = "0".repeat(64)))) {
            assertFalse(h.chain.loadProposalPage(key, invalid) is RepositoryResult.Success)
        }
        h.number("52")
        assertEquals("CHANGED_HEADER", assertIs<RepositoryResult.Failure>(h.chain.loadProposalPage(key, cursor)).code)
        h.number("51")
        val proposal = SquadsPda.proposal(key.value, "1").pubkey
        val transaction = SquadsPda.transaction(key.value, "1").pubkey
        for ((address, offset) in listOf(proposal to 57, proposal to 40, transaction to 80, transaction to 72)) {
            h.mutation = { _, row -> if (row.address.value == address) row.editBytes {
                it.put(offset, (it.get(offset).toInt() xor 1).toByte())
            } else row }
            assertFalse(h.chain.loadProposalPage(key, cursor) is RepositoryResult.Success)
        }
        h.mutation = { host, row ->
            if (host == h.pair.secondary && row.address.value == proposal) row.editBytes { it.putLong(49, 99) } else row
        }
        assertIs<RepositoryResult.EndpointMismatch>(h.chain.loadProposalPage(key, cursor))
    }

    @Test fun changedTimeLockBetweenTheFortyNinthAndFiftiethReadsRejectsTheWholePage() {
        h.number("50")
        h.pair("50")
        val perHost = mutableMapOf<String, Int>()
        h.mutation = { host, row ->
            if (row.address != key) row else {
                val count = (perHost[host] ?: 0) + 1
                perHost[host] = count
                if (count == 3) row.editBytes { it.putInt(74, 600) } else row
            }
        }
        assertEquals("CHANGED_HEADER", assertIs<RepositoryResult.Failure>(h.chain.loadProposalPage(key)).code)
    }

    @Test fun checkedHeaderControlsStaleVotesApprovedVaultConfigAndReadOnlyBatch() {
        val transfer = h.f.transfer
        val original = transfer.proposalRows().getValue(transfer.p.transactionAddress)
        h.records[key.value] = h.f.rosterRow(h.f.roster.copy(transactionIndex = "5", staleTransactionIndex = "4", timeLock = 600L))
        for (n in 1..5) {
            val number = n.toString()
            h.pair(number, executed = false)
            val proposal = SquadsPda.proposal(key.value, number).pubkey
            if (n > 1) h.records[proposal] = requireNotNull(h.records[proposal]).editBytes { it.put(48, 3.toByte()) }
            if (n == 3 || n == 4) {
                val tx = SquadsPda.transaction(key.value, number)
                val vault = original.copy(address = Address(tx.pubkey)).editBytes {
                    it.putLong(72, n.toLong())
                    it.put(80, tx.bump.toByte())
                }
                h.records[tx.pubkey] = if (n == 3) vault else {
                    val raw = Base64.getDecoder().decode(vault.dataB64).copyOf(83) + byteArrayOf(1) + ByteArray(7)
                    MessageDigest.getInstance("SHA-256").digest("account:Batch".toByteArray()).copyInto(raw, 0, 0, 8)
                    vault.copy(dataB64 = Base64.getEncoder().encodeToString(raw))
                }
            }
        }
        val result = page()
        assertTrue(result.incomplete.isEmpty())
        val byIndex = result.entries.associateBy { it.index.value }
        val staleVote = byIndex.getValue("1")
        val staleConfig = byIndex.getValue("2")
        val vault = byIndex.getValue("3")
        val batch = byIndex.getValue("4")
        val config = byIndex.getValue("5")
        val member = result.header.members.first { it.key == h.f.actor }
        val unlock = 1_800_000_600_000L
        assertFalse(staleVote.isOpen())
        assertNull(staleVote.requestLabel(member, unlock))
        assertFalse(staleConfig.isOpen())
        assertNull(staleConfig.executableAt)
        assertEquals(ProposalViewKind.V_vault, vault.kind)
        assertTrue(vault.stale && vault.isOpen())
        assertEquals(unlock, vault.executableAt)
        assertNull(vault.requestLabel(member, unlock - 1))
        assertEquals("Check execution", vault.requestLabel(member, unlock))
        assertTrue(batch.stale && batch.isOpen())
        assertEquals(ProposalViewKind.V_batch, batch.kind)
        assertEquals(unlock, batch.executableAt)
        assertNull(batch.requestLabel(member, unlock))
        assertTrue(config.isOpen() && !config.stale)
        assertEquals(unlock, config.executableAt)
    }
}
