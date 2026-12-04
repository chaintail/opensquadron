package com.opensquadron.app.data.api

import opensquadron.chaincore.model.*

/** Read projections only. Signing must freshly read and compare both RPC endpoints on device. */
interface SquadronRepository {
    suspend fun list(member: Address? = null): RepositoryResult<List<SquadronListItem>>
    suspend fun snapshot(multisig: Address): RepositoryResult<SquadronSnapshot>
    suspend fun overview(multisig: Address): RepositoryResult<SquadronOverview>
    suspend fun balances(multisig: Address, vaultIndex: Long? = null): RepositoryResult<List<ValuedBalance>>
}

interface ProposalRepository {
    suspend fun list(multisig: Address): RepositoryResult<List<ProposalView>>
    suspend fun get(multisig: Address, index: U64): RepositoryResult<ProposalView>
    suspend fun intel(multisig: Address, index: U64): RepositoryResult<List<Finding>>
}

interface PositionRepository {
    suspend fun list(multisig: Address): RepositoryResult<List<PerpPosition>>
}

interface RiskRepository {
    suspend fun report(multisig: Address): RepositoryResult<RiskReport>
    suspend fun health(multisig: Address): RepositoryResult<List<Finding>>
}

interface MarketRepository {
    /** Missing assets are reported as unavailable rather than silently omitted. */
    suspend fun prices(mints: List<AssetMint>): RepositoryResult<Map<AssetMint, ReadingExact>>
}

/**
 * Startup supplies one graph to features; there is no global provider or runtime mode switch.
 * A read result, including ProposalView.read, never authorizes signing.
 */
data class DataRepositories(
    val squadrons: SquadronRepository,
    val proposals: ProposalRepository,
    val positions: PositionRepository,
    val risk: RiskRepository,
    val market: MarketRepository,
)

sealed interface RepositoryResult<out T> {
    data class Success<T>(val value: T) : RepositoryResult<T>
    data class NotFound(val resource: String) : RepositoryResult<Nothing>
    data class Unavailable(val resource: String) : RepositoryResult<Nothing>
    /** A live provider must preserve this Stop; no acknowledgement can turn it into Success. */
    data class EndpointMismatch(val read: VerifiedRead) : RepositoryResult<Nothing> {
        init { require(!read.match) { "An endpoint mismatch must contain a non-matching read" } }
    }
    data class Failure(val code: String, val message: String) : RepositoryResult<Nothing>
}
