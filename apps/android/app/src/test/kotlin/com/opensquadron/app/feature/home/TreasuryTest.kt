package com.opensquadron.app.feature.home

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.member
import com.opensquadron.app.feature.squadrons.multisig
import com.opensquadron.app.ui.kit.Fmt
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.SquadronOverview
import org.junit.Test

internal class TreasuryFixture {
    private val root = File(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private fun file(path: String) = File(root, path).readText()
    val overview = ContractJson.decode<SquadronOverview>("SquadronOverview",
        file("apps/android/app/src/debug/assets/fixtures/android/overview.json"))
    val proposals = ContractJson.decode<List<ProposalView>>("ProposalView[]",
        file("packages/contracts/fixtures/core/proposals.json"))
    val positions = ContractJson.decode<List<PerpPosition>>("PerpPosition[]",
        file("packages/contracts/fixtures/core/positions.json"))
    val reads = TreasuryReads(
        proposals = RepositoryResult.Success(proposals),
        overview = RepositoryResult.Success(overview),
        positions = RepositoryResult.Success(positions), positionsAt = overview.observedAt,
        health = RepositoryResult.Success(emptyList()), healthAt = overview.observedAt,
    )
    val verified = BalanceRead.Verified(
        items = overview.balances.filter { it.holder.value == "vault" }.map {
            Holding(it.vaultIndex.toInt(), it.asset.mint.value, it.amount.value, it.asset.decimals.toInt())
        } + Holding(1, "SOL", "0", 9),
        earliestSlot = overview.snapshot.slot, incompleteVaults = emptySet(),
    )
    val identity = with(overview.snapshot) {
        SquadronIdentity(multisig, threshold.toInt(), members.map { it.key }, timeLockSec, configAuthority, slot,
            members.filter { it.vote }.map { it.key }.toSet(), members.filter { it.execute }.map { it.key }.toSet(),
            members.filter { it.initiate }.map { it.key }.toSet())
    }
    val now = overview.observedAt + 5_000
}

class TreasuryTest {
    private val f = TreasuryFixture()
    private val overview = f.overview
    private val identity = f.identity
    private val active = f.proposals.first { it.index.value == "6" }

    @Test
    fun checksProjectionVaultDerivationsAndRejectsForeignOwners() {
        val derived = overview.snapshot.vaults.map { it.copy(address = vaultAddress(identity.address, it.index.toInt())) }
        val valid = overview.copy(snapshot = overview.snapshot.copy(vaults = derived),
            balances = overview.balances.map { it.copy(owner = derived[it.vaultIndex.toInt()].address) })
        fun validate(value: SquadronOverview) = validateOverview(RepositoryResult.Success(value), identity)
        assertIs<RepositoryResult.Success<*>>(validate(valid))
        assertIs<RepositoryResult.Unavailable>(validate(valid.copy(snapshot = valid.snapshot.copy(multisig = multisig))))
        assertIs<RepositoryResult.Unavailable>(validate(valid.copy(snapshot = valid.snapshot.copy(vaults = derived + derived.first()))))
        assertIs<RepositoryResult.Unavailable>(validate(valid.copy(balances = listOf(valid.balances.first().copy(owner = member)))))
        assertIs<RepositoryResult.Unavailable>(validate(valid.copy(snapshot = valid.snapshot.copy(vaults = listOf(derived.first().copy(address = member))))))
    }

    @Test
    fun chainAmountAndMintDecimalsMustMatchAndExpiredPricesCannotMakeTotals() {
        val sol = f.verified.items.first()
        assertEquals("967.40", sol.usd(overview, f.now))
        assertNull(sol.copy(raw = "6999999999").usd(overview, f.now))
        assertNull(sol.copy(decimals = 8).usd(overview, f.now))
        assertNull(sol.copy(vault = 1).usd(overview, f.now))
        assertNull(sol.usd(overview, f.now + 60_000))
        assertNull(sol.usd(overview, overview.observedAt - 1))
        assertNull(sol.usd(null, f.now))
        assertTrue(overview.reconciles(f.verified.items, f.now))
        assertFalse(overview.reconciles(f.verified.items.drop(1), f.now))
        val segments = allocation(f.verified.items, overview, f.now)
        assertEquals(listOf("USDC", "SOL"), segments.map { it.label })
        assertEquals("16197.4", Fmt.sumExact(segments.map { it.value }))
    }

    @Test
    fun requiresARecentReceiptFromTheCurrentProvidersForThisSquadron() {
        val providers = active.read.endpoints
        val pair = EndpointPair(providers.first(), providers.last())
        fun validate(p: ProposalView) = validateQueue(RepositoryResult.Success(listOf(p)), identity.copy(slot = 1), pair)
        assertIs<RepositoryResult.Success<*>>(validate(active))
        assertIs<RepositoryResult.Unavailable>(validate(active.copy(multisig = multisig)))
        assertIs<RepositoryResult.Unavailable>(validate(active.copy(threshold = 3)))
        assertIs<RepositoryResult.Unavailable>(validate(active.copy(read = active.read.copy(accounts = emptyList()))))
        val rotated = validate(active.copy(read = active.read.copy(endpoints = providers.reversed())))
        assertIs<RepositoryResult.EndpointMismatch>(rotated)
        assertTrue(TreasuryReads(proposals = rotated).stopped)
        assertTrue(TreasuryReads(clockMismatch = true).stopped)
    }

    @Test
    fun neverTreatsAnObserverOrAnExistingVoteAsAnAction() {
        val voter = identity.voters.first { it !in active.approved }
        assertEquals(Attention.Vote, attention(active, identity, voter, null))
        assertEquals(Attention.Voted, attention(active, identity, active.approved.first(), null))
        assertEquals(Attention.Watch, attention(active, identity, member, null))
        assertEquals(Attention.Watch, attention(active, identity, null, null))
        assertEquals(Attention.Watch, attention(active.copy(stale = true), identity, voter, null))
        assertEquals(Attention.Watch, attention(active.copy(read = active.read.copy(match = false)), identity, voter, null))
    }

    @Test
    fun executionNeedsAnExecutorAndAgreementOnChainTime() {
        val approved = f.proposals.first { it.index.value == "5" }.copy(executableAt = 5000L)
        val executor = identity.executors.first()
        assertEquals(Attention.Waiting, attention(approved, identity, executor, null))
        assertEquals(Attention.Waiting, attention(approved, identity, executor, 4999))
        assertEquals(Attention.Execute, attention(approved, identity, executor, 5000))
        assertEquals(Attention.Watch, attention(approved, identity, member, 5000))
        assertEquals(Attention.Execute, attention(approved.copy(stale = true), identity, executor, 5000))
        assertEquals(Attention.Watch, attention(approved.copy(stale = true,
            kind = opensquadron.chaincore.model.ProposalViewKind.V_config), identity, executor, 5000))
    }

    @Test
    fun isolatesVaultChoicesAndRetainsConfigurationProposals() {
        assertNotEquals(vaultPreference(multisig), vaultPreference(identity.address))
        assertEquals(listOf(0, 1, 3, 7), knownVaults(f.reads, 7, setOf(-1, 3, 256)))
        val reads = TreasuryReads(proposals = RepositoryResult.Success(listOf(active, active.copy(vaultIndex = null))))
        val results = actionable(reads, identity, member, 1)
        assertEquals(1, results.size)
        assertNull(results.single().first.vaultIndex)
    }
}
