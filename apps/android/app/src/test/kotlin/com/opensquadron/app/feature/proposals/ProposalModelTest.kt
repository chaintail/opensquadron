package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.*
import java.nio.file.Path
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

internal object ProposalFixtures {
    private val root = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")), "packages/contracts/fixtures/core")
    private val fixtures = CoreFixtureLoader { root.resolve(it).toFile().readText() }.loadAll()
    val rows = fixtures.proposals
    val squad = fixtures.snapshot
    val voter = squad.members[1].key
    val now = requireNotNull(rows.first { it.status == ProposalStatus.V_approved }.executableAt)
    fun queue(member: Address? = voter) = ProposalQueue(squad.multisig, member).resolve(
        RepositoryResult.Success(squad), RepositoryResult.Success(rows),
    )

    /** For rendering and role rules only. Never enters a signing flow. */
    fun snapshot(view: ProposalView, lock: Long = squad.timeLockSec) = VerifiedProposalSnapshot(
        proposal = view, voters = squad.members.filter { it.vote }.map { it.key },
        executors = squad.members.filter { it.execute }.map { it.key }, timeLockSec = lock,
        slot = squad.slot, payload = byteArrayOf(), transactionAccountBytes = byteArrayOf(),
        chainNowMs = now, readAtLocalMs = now,
    )
}

class ProposalModelTest {
    private val fixture = ProposalFixtures
    private val now = fixture.now
    private val viewer = fixture.voter
    private val rows = fixture.rows

    @Test fun strictLinkAndUnsignedIndex() {
        val key = fixture.squad.multisig.value
        assertEquals("proposal/$key/18446744073709551615", ProposalTarget.parse(key, "18446744073709551615")?.route)
        for (bad in listOf(null, "0", "01", "-1", "+1", "1.0", "18446744073709551616")) {
            assertNull(ProposalTarget.parse(key, bad))
        }
        assertNull(ProposalTarget.parse(null, "5"))
        assertNull(ProposalTarget.parse("not-a-key", "5"))
        assertFalse(ProposalTarget(viewer, rows[4].index).matches(rows[4]))
        assertFalse(ProposalTarget(fixture.squad.multisig, rows[2].index).matches(rows[4]))
        assertEquals("example.org", rpcHost("https://example.org/path?token=redacted"))
    }

    @Test fun historyRoleClockAndScope() {
        val queue = fixture.queue()
        assertTrue(queue.showMine)
        assertEquals(setOf("1", "2", "3", "4"), queue.rows(QueueTab.History, now).map { it.index.value }.toSet())
        assertEquals(setOf("5", "6", "7", "8"), queue.rows(QueueTab.Active, now).map { it.index.value }.toSet())
        assertFalse(queue.rows(QueueTab.Mine, now - 1).contains(rows[4]))
        assertTrue(queue.rows(QueueTab.Mine, now).contains(rows[4]))
        assertTrue(queue.rows(QueueTab.Mine, now).contains(rows[5]))
        assertFalse(fixture.queue(null).showMine)
        assertTrue(fixture.queue(null).rows(QueueTab.Mine, now).isEmpty())
        assertFalse(fixture.queue(fixture.squad.members.last().key).showMine)
        assertFalse(rows[5].copy(stale = true).isOpen())
        assertTrue(rows[4].copy(stale = true).isOpen())
        assertFalse(rows[4].copy(stale = true, kind = ProposalViewKind.V_config).isOpen())
    }

    @Test fun anApprovedVaultSurvivesSettingsChangesAndAPartialVoteDoesNotPauseIt() {
        val before = now - 1
        val first = fixture.squad.members.first { it.vote && it.key != viewer }.key
        val view = rows[4].copy(stale = true, cancelled = listOf(first))
        val snapshot = fixture.snapshot(view)
        val member = requireNotNull(fixture.queue().member)
        assertEquals(600L, snapshot.timeLockSec)
        assertEquals(1_796_385_960_000L, now)
        assertEquals("Review cancellation", view.requestLabel(member, before))
        assertEquals(listOf(SignFlowAction.Cancel), allowedActions(snapshot, viewer, before))
        assertEquals(listOf(SignFlowAction.Cancel, SignFlowAction.Execute), allowedActions(snapshot, viewer, now))
        assertEquals("Time lock ended", view.stateLabel(now))
        val voted = fixture.snapshot(view.copy(cancelled = listOf(viewer)))
        assertEquals(emptyList(), allowedActions(voted, viewer, before))
        assertEquals(listOf(SignFlowAction.Execute), allowedActions(voted, viewer, now))
        val later = fixture.snapshot(view, lock = 900L)
        assertEquals(listOf(SignFlowAction.Cancel), allowedActions(later, viewer, now))
        val staleConfig = fixture.snapshot(view.copy(kind = ProposalViewKind.V_config))
        assertEquals(listOf(SignFlowAction.Cancel), allowedActions(staleConfig, viewer, now))
        val batch = view.copy(kind = ProposalViewKind.V_batch)
        assertTrue(batch.isOpen())
        assertEquals(emptyList(), allowedActions(fixture.snapshot(batch), viewer, now))
        assertNull(batch.requestLabel(member, now))
        listOf(ProposalStatus.V_cancelled, ProposalStatus.V_executed).forEach {
            assertTrue(allowedActions(fixture.snapshot(view.copy(status = it)), viewer, now).isEmpty())
        }
    }

    @Test fun aRetainedBallotBelongsToAMemberEvenAfterLosingVotePermission() {
        val departed = rows[4].multisig
        val retained = fixture.squad.members.last().key
        val view = rows[4].copy(cancelled = listOf(departed, retained))
        val snapshot = VerifiedProposalSnapshot(
            proposal = view, voters = listOf(viewer), executors = listOf(viewer),
            members = listOf(viewer, retained), timeLockSec = 600, slot = fixture.squad.slot,
            payload = byteArrayOf(), transactionAccountBytes = byteArrayOf(),
            chainNowMs = now, readAtLocalMs = now,
        )
        assertEquals(1, snapshot.cancellationVotes)
        assertEquals(1, SignRules.toSummary(snapshot).cancelledCount)
        val queue = fixture.queue().copy(proposals = listOf(view))
        assertEquals(listOf(view), queue.rows(QueueTab.Mine, now - 1))
        val outside = queue.copy(proposals = listOf(view.copy(cancelled = listOf(departed))))
        assertTrue(outside.rows(QueueTab.Mine, now - 1).isEmpty())
    }

    @Test fun networkRecoveryRetainsOnlyTheSameSquadron() {
        val queue = fixture.queue()
        val squad = RepositoryResult.Success(fixture.squad)
        val limited = queue.resolve(squad, RepositoryResult.Failure("RPC_ERROR", "HTTP 429"))
        assertEquals(RATE_LIMIT, limited.warning)
        assertEquals(queue.proposals, limited.proposals)
        assertEquals(UNAVAILABLE, queue.resolve(squad, RepositoryResult.Unavailable("proposals")).warning)
        val foreign = queue.resolve(squad, RepositoryResult.Success(listOf(rows[5].copy(multisig = viewer))))
        assertEquals(WRONG_PROPOSAL, foreign.warning)
        assertTrue(foreign.proposals.isEmpty())
        val mismatch = queue.resolve(squad, RepositoryResult.EndpointMismatch(rows[0].read.copy(match = false)))
        assertEquals(DISAGREEMENT, mismatch.warning)
        assertTrue(mismatch.proposals.isEmpty())
        val fresh = mismatch.resolve(squad, RepositoryResult.Success(rows))
        assertEquals(queue, fresh)
    }

    @Test fun exactLinkCannotSubstituteProposalOrMismatch() = runTest {
        val original = rows.first()
        val target = ProposalTarget(original.multisig, original.index)
        val pair = EndpointPair(original.read.endpoints.first(), original.read.endpoints.last())
        val view = original.copy(pdas = ProposalViewPdas(
            Address(SquadsPda.transaction(target.multisig.value, target.index.value).pubkey),
            Address(SquadsPda.proposal(target.multisig.value, target.index.value).pubkey),
        ))
        var response: SignReadResult = SignReadResult.Success(fixture.snapshot(view))
        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult {
                assertEquals(target, ProposalTarget(multisig, index))
                return response
            }
            override suspend fun prepareTransaction(action: SignFlowAction, snapshot: VerifiedProposalSnapshot, member: Address) =
                error("No wallet preparation in the review")
            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long) = error("No signatures")
        }
        suspend fun read() = loadReview(target, pair, gateway) { _, _ -> error("A config isn't a vault") }
        assertIs<DetailRead.Ready>(read())
        response = SignReadResult.Success(fixture.snapshot(view.copy(multisig = viewer)))
        assertEquals(DetailRead.Problem(WRONG_PROPOSAL), read())
        response = SignReadResult.Success(fixture.snapshot(view.copy(index = U64("3"))))
        assertEquals(DetailRead.Problem(WRONG_PROPOSAL), read())
        response = SignReadResult.EndpointMismatch(original.read.endpoints)
        assertEquals(DetailRead.Problem(DISAGREEMENT), read())
        response = SignReadResult.Failure("RPC_ERROR", "429")
        assertEquals(DetailRead.Problem(RATE_LIMIT), read())
    }

    @Test fun permissionsStaleAndMissingDecodeBlockActions() {
        fun choices(view: ProposalView, at: Long = now, key: Address? = viewer) = allowedActions(fixture.snapshot(view), key, at)
        assertTrue(choices(rows[5], key = null).isEmpty())
        assertTrue(choices(rows[5].copy(stale = true)).isEmpty())
        assertTrue(choices(rows[5].copy(read = rows[5].read.copy(match = false))).isEmpty())
        assertFalse(SignFlowAction.Approve in choices(rows[6]))
        assertTrue(SignFlowAction.Execute !in choices(rows[4], now - 1))
        assertTrue(SignFlowAction.Execute in choices(rows[4], now))
        assertTrue(SignFlowAction.Approve in choices(rows[5]))
        assertTrue(SignFlowAction.ApproveAndExecute !in allowedActions(fixture.snapshot(rows[5], 0), viewer, now))
        val unconfirmed = SimulationCheck(SimulationCheckScope.V_innerAsVault, SimulationCheckVerdict.V_unconfirmed, diffs = emptyList())
        val review = ProposalReview(fixture.snapshot(rows[5]), emptyList(), unconfirmed)
        assertTrue(SignFlowAction.Approve !in review.choices(viewer, now))
    }

    @Test fun exactLamportsAndContradictions() {
        val asset = AssetRef(AssetMint("SOL"), "SOL", 9)
        val vault = fixture.squad.vaults.first().address
        val transfer = DecodedActionTransfer(asset = asset, from = vault, to = viewer, amount = Exact("0.000000001"))
        val before = AccountInfo(vault, Address("1".repeat(32)), U64("18446744073709551615"), false, "", 90)
        val after = before.copy(lamports = U64("18446744073709551614"))
        val credit = before.copy(address = viewer, lamports = U64("1"))
        val changes = simulatedDiffs(vault, listOf(transfer), listOf(vault, viewer), listOf(before, null), listOf(after, credit))
        assertEquals(2, changes.size)
        assertTrue(transfersAgree(listOf(transfer), changes))
        assertFalse(transfersAgree(listOf(transfer.copy(amount = Exact("0.000000002"))), changes))
        assertFalse(transfersAgree(listOf(transfer), changes.take(1)))
        assertEquals("00ff01", byteArrayOf(0, -1, 1).hexBytes())
    }
}
