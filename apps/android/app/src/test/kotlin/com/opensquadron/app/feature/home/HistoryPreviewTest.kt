package com.opensquadron.app.feature.home

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.proposals.InboxHarness
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.recentProposalSummary
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

class HistoryPreviewTest {
    private val f = InboxHarness()
    private val h = f.h
    private val other = Address(h.f.other)
    private val keys = listOf(f.owner, other)
    private val identity = SquadronIdentity(f.key, 2, keys, h.f.roster.timeLock, null, h.slot,
        keys.toSet(), keys.toSet(), keys.toSet())

    @Test fun previewsDistinguishEmptySparseOrphanAndCompleteReads() = runBlocking {
        suspend fun preview() = readProposalPreview(f.graph.proposals, identity, h.pair)
        assertTrue(preview().complete)
        h.number("3")
        h.pair("1", executed = false)
        val sparse = preview()
        assertFalse(sparse.complete)
        assertTrue(assertIs<RepositoryResult.Success<*>>(sparse.result).value == emptyList<Any>())
        h.number("2")
        h.pair("2")
        h.records.remove(SquadsPda.transaction(f.key.value, "2").pubkey)
        val orphan = preview()
        assertFalse(orphan.complete)
        val partial = TreasuryReads(proposals = orphan.result, queueComplete = orphan.complete)
        assertEquals("1", partial.queue?.single()?.index?.value)
        assertFalse(partial.queueComplete)
        h.pair("2")
        val complete = preview()
        assertTrue(complete.complete)
        assertEquals(h.slot, complete.throughSlot)
        assertEquals(2, TreasuryReads(proposals = complete.result).queue?.size)
    }

    @Test fun changedPermissionsTimeLockOrProviderPairRejectAnOtherwiseEmptyPreview() = runBlocking {
        h.number("2")
        val page = f.page()
        for (roster in listOf(identity.copy(slot = h.slot + 1), identity.copy(timeLockSeconds = 1),
            identity.copy(threshold = 1), identity.copy(voters = setOf(other)),
            identity.copy(executors = setOf(f.owner)), identity.copy(initiators = emptySet()),
            identity.copy(members = keys.reversed()))) {
            assertIs<RepositoryResult.Unavailable>(validatePreview(page, roster, h.pair).result)
        }
        val pair = h.pair.copy(primary = h.pair.secondary, secondary = h.pair.primary)
        assertIs<RepositoryResult.EndpointMismatch>(validatePreview(page, identity, pair).result)
        Unit
    }

    @Test fun independentVoteAndExecutePermissionsRespectLiveCancellationAndUnsupportedBatches() {
        val fixture = TreasuryFixture()
        val base = fixture.identity
        val voter = base.voters.first()
        val signer = base.members.first { it != voter }
        val roles = base.copy(voters = setOf(voter), executors = setOf(signer))
        val active = fixture.proposals[5]
        val approved = fixture.proposals[4].copy(stale = true, executableAt = 5_000L, cancelled = listOf(signer))
        val config = approved.copy(kind = ProposalViewKind.V_config, executableAt = null, vaultIndex = null)
        assertEquals(Attention.Cancel, attention(approved, roles, voter, 6_000))
        assertEquals(Attention.Waiting, attention(approved, roles, signer, 4_999))
        assertEquals(Attention.Execute, attention(approved, roles, signer, 5_000))
        assertEquals(Attention.Cancel, attention(config, roles, voter, 6_000))
        assertEquals(Attention.Watch, attention(config, roles, signer, 6_000))
        assertEquals(Attention.Watch, attention(config.copy(cancelled = listOf(voter)), roles, voter, 6_000))
        assertEquals(Attention.Watch, attention(config.copy(cancelled = listOf(base.address)), roles, voter, 6_000))
        for (row in listOf(active, approved)) {
            val batch = row.copy(kind = ProposalViewKind.V_batch)
            assertEquals(Attention.Watch, attention(batch, roles, voter, 6_000))
            assertEquals(Attention.Watch, attention(batch, roles, signer, 6_000))
        }
        val reads = TreasuryReads(proposals = RepositoryResult.Success(listOf(config, active.copy(stale = true))))
        assertEquals(listOf(config to Attention.Cancel), actionable(reads, roles, voter, 0))
        assertTrue(actionable(reads, roles, signer, 0).isEmpty())
    }

    @Test fun savedSquadronSamplesNeverAssertAnEmptyDecisionQueue() {
        val fixture = TreasuryFixture()
        assertTrue(recentProposalSummary(emptyList()).contains("earlier votes"))
        val closed = recentProposalSummary(fixture.proposals.take(2))
        assertTrue(closed.contains("Earlier votes"))
        assertFalse(closed.contains("0 pending"))
        assertTrue(recentProposalSummary(fixture.proposals).contains("4 pending"))
    }
}
