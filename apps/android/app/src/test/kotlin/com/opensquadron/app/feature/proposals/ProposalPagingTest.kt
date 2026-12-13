package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.api.*
import com.opensquadron.app.data.live.LiveDataConfig
import com.opensquadron.app.data.live.LiveRepositories
import com.opensquadron.app.feature.activity.ActivityHarness
import com.opensquadron.app.feature.activity.editBytes
import kotlin.test.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

internal class InboxHarness {
    val h = ActivityHarness()
    val key = h.scope.squadron
    val owner = h.f.actor
    val endpoints = listOf(h.pair.primary, h.pair.secondary)
    val live = LiveRepositories(
        LiveDataConfig(h.pair.primary, h.pair.secondary, maxProposals = 2), h.transport,
    ).repositories
    val source = live.proposals as PagedProposalRepository
    val initial = ProposalQueue(key, owner, expectedEndpoints = endpoints)
    val requested = mutableListOf<ProposalCursor?>()
    var response: suspend (Address, ProposalCursor?) -> RepositoryResult<ProposalPage> = { id, cursor -> source.page(id, cursor) }
    val graph = live.copy(proposals = object : PagedProposalRepository by source {
        override suspend fun page(multisig: Address, cursor: ProposalCursor?): RepositoryResult<ProposalPage> {
            requested += cursor
            return response(multisig, cursor)
        }
        override suspend fun list(multisig: Address) = error("The inbox must never use the truncated legacy list")
    })
    suspend fun page(cursor: ProposalCursor? = null) = assertIs<RepositoryResult.Success<ProposalPage>>(source.page(key, cursor)).value
}

class ProposalPagingTest {
    private val f = InboxHarness()
    private val h = f.h
    private val now = 1_800_012_345_000L

    @Test fun theLiveInboxTraversesAClosedPageAndRefreshReflectsReclaimedRows() = runBlocking {
        h.number("5")
        h.pair("5")
        h.pair("1", executed = false)
        val first = loadQueue(f.initial, f.graph)
        assertNotNull(first.member)
        assertTrue(first.partial && first.canLoadEarlier)
        assertTrue(first.rows(QueueTab.Mine, now).isEmpty())
        assertEquals("Checked #4 through #5.", first.range?.scope)
        val next = loadQueue(first, f.graph, earlier = true)
        assertEquals(first.proposals, next.proposals)
        assertTrue(next.canLoadEarlier)
        val all = loadQueue(next, f.graph, earlier = true)
        assertFalse(all.partial || all.canLoadEarlier)
        assertEquals(listOf("5", "1"), all.proposals.map { it.index.value })
        assertEquals(U64("1"), all.rows(QueueTab.Mine, now).single().index)
        assertEquals(listOf(null, "3", "1"), f.requested.map { it?.next?.value })
        h.records.remove(SquadsPda.proposal(f.key.value, "5").pubkey)
        h.records.remove(SquadsPda.transaction(f.key.value, "5").pubkey)
        val refreshed = loadQueue(all, f.graph)
        assertTrue(refreshed.proposals.isEmpty() && refreshed.partial)
        assertNull(f.requested.last())
        assertFalse(h.calls.any { it.first == "getProgramAccounts" })
    }

    @Test fun failedEarlierReadKeepsPreviousRowsAndRetriesTheSameCursor() = runBlocking {
        h.number("3")
        h.pair("3", executed = false)
        h.pair("1", executed = false)
        val first = loadQueue(f.initial, f.graph)
        val cursor = assertNotNull(first.range?.next)
        f.response = { _, _ -> RepositoryResult.Failure("RPC_ERROR", "429") }
        val failed = loadQueue(first, f.graph, earlier = true)
        assertEquals(RATE_LIMIT, failed.warning)
        assertEquals(first.proposals, failed.proposals)
        assertTrue(failed.failedEarlier && failed.canLoadEarlier)
        f.response = { id, from -> f.source.page(id, from) }
        val matched = loadQueue(failed, f.graph, earlier = true)
        assertEquals(listOf(cursor, cursor), f.requested.takeLast(2))
        assertNull(matched.warning)
        assertEquals(listOf("3", "1"), matched.rows(QueueTab.Mine, now).map { it.index.value })
        assertFalse(matched.failedEarlier || matched.partial)
        val repeated = loadQueue(matched, f.graph, earlier = true)
        assertEquals(matched, repeated)
        assertEquals(3, f.requested.size)
    }

    @Test fun disputedOlderDataNeverMergesAndAChangedHeaderRequiresRefresh() = runBlocking {
        h.number("3")
        h.pair("3")
        h.pair("1")
        val first = loadQueue(f.initial, f.graph)
        val address = SquadsPda.proposal(f.key.value, "1").pubkey
        h.mutation = { host, row ->
            if (host == h.pair.secondary && row.address.value == address) row.editBytes { it.putLong(49, 123) } else row
        }
        val mismatch = loadQueue(first, f.graph, earlier = true)
        assertEquals(DISAGREEMENT, mismatch.warning)
        assertEquals(first.proposals, mismatch.proposals)
        h.mutation = { _, row -> row }
        h.records[f.key.value] = h.f.rosterRow(h.f.roster.copy(transactionIndex = "3", timeLock = 90))
        val changed = loadQueue(mismatch, f.graph, earlier = true)
        assertEquals(CHANGED_HEADER, changed.warning)
        assertEquals(first.proposals, changed.proposals)
        assertFalse(changed.canLoadEarlier)
        val refreshed = loadQueue(changed, f.graph)
        assertNull(refreshed.warning)
        assertTrue(refreshed.canLoadEarlier)
        assertEquals(90L, refreshed.range?.header?.timeLockSec)
    }

    @Test fun unexpectedPairsForeignSquadronsAndOverlappingRangesCannotEnterTheInbox() = runBlocking {
        h.number("3")
        h.pair("3")
        val page = f.page()
        val wrongPair = f.initial.copy(expectedEndpoints = f.endpoints.reversed()).acceptPage(page, false)
        assertEquals(DISAGREEMENT, wrongPair.warning)
        assertTrue(wrongPair.proposals.isEmpty())
        val another = f.initial.copy(multisig = f.owner).acceptPage(page, false)
        assertEquals(WRONG_PROPOSAL, another.warning)
        assertNull(another.member)
        val first = f.initial.acceptPage(page, false)
        val repeated = first.acceptPage(page, true)
        assertEquals(WRONG_PROPOSAL, repeated.warning)
        assertEquals(first.proposals, repeated.proposals)
        assertFalse(repeated.canLoadEarlier)
        assertFailsWith<IllegalArgumentException> { page.copy(absent = 0, entries = page.entries + page.entries) }
        assertFailsWith<IllegalArgumentException> { page.copy(next = null) }
        Unit
    }

    @Test fun cancellationWhileWaitingCannotInstallALatePageOrTurnIntoAnError() = runBlocking {
        h.number("3")
        h.pair("3")
        h.pair("1")
        val first = loadQueue(f.initial, f.graph)
        val earlier = f.page(first.range?.next)
        var delivered = false
        var cancelled = false
        f.response = { _, _ ->
            try { awaitCancellation() } catch (_: CancellationException) {
                cancelled = true
                RepositoryResult.Success(earlier)
            }
        }
        val call = async(start = CoroutineStart.UNDISPATCHED) {
            loadQueue(first, f.graph, earlier = true).also { delivered = true }
        }
        call.cancelAndJoin()
        assertTrue(cancelled && call.isCancelled)
        assertFalse(delivered)
        assertEquals("3", first.proposals.single().index.value)
    }
}
