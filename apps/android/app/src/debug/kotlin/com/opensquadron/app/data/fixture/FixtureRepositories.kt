package com.opensquadron.app.data.fixture

import opensquadron.chaincore.model.*
import com.opensquadron.app.data.api.*

/**
 * Caller owns asset access. No address, balance or fixture JSON is embedded in application code.
 * Pass { path -> context.assets.open(path).bufferedReader().use { it.readText() } } in debug.
 * Bad or missing assets fail construction; they never become an empty portfolio.
 */
class FixtureRepositories(readText: (String) -> String) {
    // Keep canonical serialized inputs private. Each call decodes a new object graph, including
    // nested maps/lists, so one screen cannot mutate another screen's repository results.
    private val files = buildMap {
        (CoreFixtureLoader.entries.keys + "index.json").forEach { put(it, readText("fixtures/core/$it")) }
        listOf("overview.json", "risk.json", "prices.json").forEach {
            put(it, readText("fixtures/android/$it"))
        }
    }
    private val initial = CoreFixtureLoader { files.getValue(it) }.loadAll()
    private val address = initial.snapshot.multisig
    private val overview = decode<SquadronOverview>("SquadronOverview", "overview.json")
    private val recordedRisk = decode<RiskReport>("RiskReport", "risk.json")

    init {
        require(overview.snapshot == initial.snapshot) { "Overview and core snapshot differ" }
        require(initial.proposals.all { it.multisig == address }) { "Proposal belongs to another squadron" }
        require(initial.proposals.map { it.index }.distinct().size == initial.proposals.size) { "Duplicate proposal index" }
        val vaults = initial.snapshot.vaults.map { it.address }.toSet()
        require(initial.positions.all { it.owner in vaults }) { "Position owner is not a squadron vault" }
        require(overview.balances.all { b -> initial.snapshot.vaults.any { it.index == b.vaultIndex && it.address == b.owner } }) {
            "Balance does not belong to its vault"
        }
        require(overview.navUsd == recordedRisk.navUsd && overview.observedAt == recordedRisk.observedAt) { "Read projections disagree" }
        prices() // Validate every recorded reading before exposing the graph.
    }

    val repositories = DataRepositories(
        squadrons = object : SquadronRepository {
            override suspend fun list(member: Address?): RepositoryResult<List<SquadronListItem>> {
                val snapshot = this@FixtureRepositories.snapshot()
                if (member != null && snapshot.members.none { it.key == member }) return success(emptyList())
                val findings = findings()
                val health = when {
                    findings.any { it.verdict == FindingVerdict.V_stop } -> "danger"
                    findings.any { it.verdict == FindingVerdict.V_review } -> "warn"
                    else -> "ok"
                }
                return success(listOf(SquadronListItem(
                    multisig = address, threshold = snapshot.threshold,
                    memberCount = snapshot.members.size.toLong(), navUsd = overview.navUsd,
                    pendingCount = overview.pendingCount, health = SquadronListItemHealth(health),
                )))
            }
            override suspend fun snapshot(multisig: Address) = scoped(multisig) { this@FixtureRepositories.snapshot() }
            override suspend fun overview(multisig: Address) = scoped(multisig) {
                decode<SquadronOverview>("SquadronOverview", "overview.json")
            }
            override suspend fun balances(multisig: Address, vaultIndex: Long?): RepositoryResult<List<ValuedBalance>> {
                if (multisig != address) return missingSquadron()
                if (vaultIndex != null && snapshot().vaults.none { it.index == vaultIndex }) return RepositoryResult.NotFound("vault")
                return success(decode<SquadronOverview>("SquadronOverview", "overview.json").balances.filter {
                    vaultIndex == null || it.vaultIndex == vaultIndex
                })
            }
        },
        proposals = object : ProposalRepository {
            override suspend fun list(multisig: Address) = scoped(multisig) { proposals() }
            override suspend fun get(multisig: Address, index: U64): RepositoryResult<ProposalView> {
                if (multisig != address) return missingSquadron()
                return proposals().find { it.index == index }?.let(::success) ?: RepositoryResult.NotFound("proposal")
            }
            override suspend fun intel(multisig: Address, index: U64): RepositoryResult<List<Finding>> {
                if (multisig != address) return missingSquadron()
                if (proposals().none { it.index == index }) return RepositoryResult.NotFound("proposal")
                // The core corpus has findings but no per-proposal association. Do not invent one.
                return RepositoryResult.Unavailable("proposal intelligence")
            }
        },
        positions = object : PositionRepository {
            override suspend fun list(multisig: Address) = scoped(multisig) {
                decode<List<PerpPosition>>("PerpPosition[]", "positions.json")
            }
        },
        risk = object : RiskRepository {
            override suspend fun report(multisig: Address) = scoped(multisig) {
                decode<RiskReport>("RiskReport", "risk.json")
            }
            override suspend fun health(multisig: Address) = scoped(multisig) { findings() }
        },
        market = object : MarketRepository {
            override suspend fun prices(mints: List<AssetMint>): RepositoryResult<Map<AssetMint, ReadingExact>> {
                val available = this@FixtureRepositories.prices()
                if (mints.any { it !in available }) return RepositoryResult.Unavailable("asset price")
                return success(mints.distinct().associateWith { available.getValue(it) })
            }
        },
    )

    private inline fun <reified T> decode(shape: String, file: String): T =
        ContractJson.decode(shape, files.getValue(file))
    private fun snapshot() = decode<SquadronSnapshot>("SquadronSnapshot", "snapshot.json")
    private fun proposals() = decode<List<ProposalView>>("ProposalView[]", "proposals.json")
    private fun findings() = decode<List<Finding>>("Finding[]", "findings.json")
    private fun prices(): Map<AssetMint, ReadingExact> {
        val elements = ContractJson.codec.parseToJsonElement(files.getValue("prices.json"))
        require(elements is kotlinx.serialization.json.JsonObject) { "Prices must be an object" }
        return elements.map { (mint, value) ->
            AssetMint(mint) to ContractJson.decode<ReadingExact>("ReadingExact", value.toString())
        }.toMap()
    }
    private fun <T> scoped(multisig: Address, read: () -> T): RepositoryResult<T> =
        if (multisig == address) success(read()) else missingSquadron()
    private fun missingSquadron() = RepositoryResult.NotFound("squadron")
    private fun <T> success(value: T) = RepositoryResult.Success(value)
}
