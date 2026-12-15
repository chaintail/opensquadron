package com.opensquadron.app.data.live

import java.net.URLEncoder
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.Finding
import opensquadron.chaincore.model.FindingVerdict
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ReadingExact
import opensquadron.chaincore.model.RiskReport
import opensquadron.chaincore.model.SquadronListItem
import opensquadron.chaincore.model.SquadronListItemHealth
import opensquadron.chaincore.model.SquadronOverview
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.ValuedBalance
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.api.MarketRepository
import com.opensquadron.app.data.api.PositionRepository
import com.opensquadron.app.data.api.PagedProposalRepository
import com.opensquadron.app.data.api.ProposalCursor
import com.opensquadron.app.data.api.ProposalPage
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.api.RiskRepository
import com.opensquadron.app.data.api.SquadronRepository

/**
 * Startup configuration for [LiveRepositories].
 *
 * [primaryRpcEndpoint] and [verificationRpcEndpoint] must be two independent HTTPS RPC providers.
 * [serverBaseUrl] is optional: when omitted, chain-backed reads (`squadrons.snapshot`,
 * `squadrons.list`, `proposals.list`, `proposals.get`) continue working from the two RPCs while
 * server-backed read models return [RepositoryResult.Unavailable].
 */
data class LiveDataConfig(
    val primaryRpcEndpoint: String,
    val verificationRpcEndpoint: String,
    val serverBaseUrl: String? = null,
    val squadrons: List<Address> = emptyList(),
    val squadronNames: Map<Address, String> = emptyMap(),
    val vaultIndexes: List<Int> = emptyList(),
    val agentKeys: Set<Address> = emptySet(),
    val memberLabels: Map<Address, String> = emptyMap(),
    val monthlySpendUsd: Exact? = null,
    val commitment: String = "confirmed",
    val maxProposals: Int = 50,
    val maxScan: Int = 1000,
    val maxVerifiedAccountsPerBatch: Int = 100,
) {
    init {
        require(vaultIndexes.all { it in 0..255 }) { "Vault indexes must be between 0 and 255" }
        require(monthlySpendUsd == null || !monthlySpendUsd.value.startsWith("-")) {
            "Monthly spend must be nonnegative"
        }
    }
}

/**
 * Live Android data layer implementing [DataRepositories].
 *
 * - Chain reads (`squadrons.snapshot`, `proposals.list`, `proposals.get`, and on-chain fields of
 *   `squadrons.list`) read accounts from both RPC endpoints through `chaincore` and compare them
 *   byte for byte. A mismatch always produces [RepositoryResult.EndpointMismatch].
 * - Projections (`squadrons.overview`, `squadrons.balances`, `proposals.intel`, `positions.list`,
 *   `risk.report`, `risk.health`, `market.prices`) come from the server read API and are validated
 *   against the committed contract schemas.
 * - Coroutine cancellation always propagates and never converts into [RepositoryResult.Failure].
 */
class LiveRepositories(
    config: LiveDataConfig,
    rpcTransport: RpcTransport = HttpRpcTransport(),
    serverTransport: ServerApiTransport = HttpServerApiTransport(),
    decoderRegistry: DecoderRegistry = createAppDecoderRegistry(),
    configDecoder: ConfigTransactionDecoder? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val squadronsProvider: () -> List<Address> = { config.squadrons },
) {
    private val squadronNames = config.squadronNames.toMap()
    private val vaultIndexes = config.vaultIndexes.toList()
    private val agentKeys = config.agentKeys.toSet()
    private val memberLabels = config.memberLabels.toMap()
    private val monthlySpendUsd = config.monthlySpendUsd

    private val rpc = SolanaRpc(
        endpoint = config.primaryRpcEndpoint,
        verificationEndpoint = config.verificationRpcEndpoint,
        transport = rpcTransport,
        defaultCommitment = config.commitment,
    )
    private val chain = VerifiedChainReader(
        rpc = rpc,
        commitment = config.commitment,
        decoderRegistry = decoderRegistry,
        configDecoder = configDecoder,
        maxProposals = config.maxProposals,
        maxScan = config.maxScan,
        // PublicNode's public Solana endpoint rejects getMultipleAccounts above ten keys.
        // Apply the lower limit to both sides so each batch compares the same accounts.
        maxVerifiedAccountsPerBatch = if (listOf(config.primaryRpcEndpoint, config.verificationRpcEndpoint).any {
                java.net.URI(it).host.equals("solana-rpc.publicnode.com", ignoreCase = true)
            }) minOf(config.maxVerifiedAccountsPerBatch, 10) else config.maxVerifiedAccountsPerBatch,
    )
    private val server = ServerApiClient(config.serverBaseUrl, serverTransport)

    private val proposalRepository = object : PagedProposalRepository {
        override suspend fun page(multisig: Address, cursor: ProposalCursor?): RepositoryResult<ProposalPage> = runIo {
            chain.loadProposalPage(multisig, cursor, agentKeys, memberLabels)
        }

        override suspend fun list(multisig: Address): RepositoryResult<List<ProposalView>> = runIo {
            chain.loadProposals(multisig)
        }

        override suspend fun get(multisig: Address, index: U64): RepositoryResult<ProposalView> = runIo {
            chain.loadProposal(multisig, index)
        }

        override suspend fun intel(multisig: Address, index: U64): RepositoryResult<List<Finding>> = runIo {
            server.getModel<List<Finding>>(
                shape = "Finding[]",
                path = "/v1/squadrons/${multisig.value}/proposals/${index.value}/intel",
                resource = "proposal intelligence",
                treatUnprocessableAsUnavailable = true,
            )
        }
    }

    private val riskRepository = object : RiskRepository {
        override suspend fun report(multisig: Address): RepositoryResult<RiskReport> = runIo {
            val query = monthlySpendQuery()
            server.getModel<RiskReport>(
                shape = "RiskReport",
                path = "/v1/squadrons/${multisig.value}/risk$query",
                resource = "risk report",
            )
        }

        override suspend fun health(multisig: Address): RepositoryResult<List<Finding>> = runIo {
            server.getModel<List<Finding>>(
                shape = "Finding[]",
                path = "/v1/squadrons/${multisig.value}/health",
                resource = "health findings",
            )
        }
    }

    private val squadronRepository = object : SquadronRepository {
        override suspend fun list(member: Address?): RepositoryResult<List<SquadronListItem>> = runIo {
            val addresses = squadronsProvider().distinct()
            val items = mutableListOf<SquadronListItem>()
            for (multisig in addresses) {
                val snapshot = when (val result = chain.loadSnapshot(multisig, vaultIndexes, agentKeys, memberLabels)) {
                    is RepositoryResult.Success -> result.value
                    is RepositoryResult.EndpointMismatch -> return@runIo result
                    is RepositoryResult.NotFound -> return@runIo result
                    is RepositoryResult.Unavailable -> return@runIo result
                    is RepositoryResult.Failure -> return@runIo result
                }
                if (member != null && snapshot.members.none { it.key == member }) continue

                val proposals = when (val result = chain.loadProposals(multisig)) {
                    is RepositoryResult.Success -> result.value
                    is RepositoryResult.EndpointMismatch -> return@runIo result
                    is RepositoryResult.NotFound -> return@runIo result
                    is RepositoryResult.Unavailable -> return@runIo result
                    is RepositoryResult.Failure -> return@runIo result
                }
                val pendingCount = proposals.count(::isPendingProposal).toLong()

                val navUsd = if (server.isConfigured) {
                    when (val ov = fetchValidatedOverview(multisig)) {
                        is RepositoryResult.Success -> ov.value.navUsd
                        else -> null
                    }
                } else {
                    null
                }
                val health = if (server.isConfigured) {
                    when (val findings = server.getModel<List<Finding>>(
                        shape = "Finding[]",
                        path = "/v1/squadrons/${multisig.value}/health",
                        resource = "health findings",
                    )) {
                        is RepositoryResult.Success -> healthFromFindings(findings.value)
                        else -> fallbackHealthFromSnapshot(snapshot)
                    }
                } else {
                    fallbackHealthFromSnapshot(snapshot)
                }

                items.add(
                    SquadronListItem(
                        multisig = multisig,
                        name = squadronNames[multisig],
                        threshold = snapshot.threshold,
                        memberCount = snapshot.members.size.toLong(),
                        navUsd = navUsd,
                        pendingCount = pendingCount,
                        health = health,
                    ),
                )
            }
            RepositoryResult.Success(items)
        }

        override suspend fun snapshot(multisig: Address): RepositoryResult<SquadronSnapshot> = runIo {
            chain.loadSnapshot(multisig, vaultIndexes, agentKeys, memberLabels)
        }

        override suspend fun overview(multisig: Address): RepositoryResult<SquadronOverview> = runIo {
            fetchValidatedOverview(multisig)
        }

        override suspend fun balances(multisig: Address, vaultIndex: Long?): RepositoryResult<List<ValuedBalance>> = runIo {
            when (val result = fetchValidatedOverview(multisig)) {
                is RepositoryResult.Success -> {
                    val ov = result.value
                    if (vaultIndex != null && ov.snapshot.vaults.none { it.index == vaultIndex }) {
                        RepositoryResult.NotFound("vault")
                    } else {
                        RepositoryResult.Success(ov.balances.filter { vaultIndex == null || it.vaultIndex == vaultIndex })
                    }
                }
                is RepositoryResult.NotFound -> result
                is RepositoryResult.Unavailable -> result
                is RepositoryResult.EndpointMismatch -> result
                is RepositoryResult.Failure -> result
            }
        }
    }

    private val positionRepository = object : PositionRepository {
        override suspend fun list(multisig: Address): RepositoryResult<List<PerpPosition>> = runIo {
            server.getModel<List<PerpPosition>>(
                shape = "PerpPosition[]",
                path = "/v1/squadrons/${multisig.value}/positions",
                resource = "positions",
            )
        }
    }

    private val marketRepository = object : MarketRepository {
        override suspend fun prices(mints: List<AssetMint>): RepositoryResult<Map<AssetMint, ReadingExact>> = runIo {
            if (mints.isEmpty()) return@runIo RepositoryResult.Success(emptyMap())
            val requested = mints.distinct()
            val collected = linkedMapOf<AssetMint, ReadingExact>()
            for (chunk in requested.chunked(MAX_PRICE_MINTS)) {
                val query = chunk.joinToString(",") { URLEncoder.encode(it.value, Charsets.UTF_8.name()) }
                val raw = when (val result = server.getJsonObject("/v1/market/prices?mints=$query", "asset price")) {
                    is RepositoryResult.Success -> result.value
                    is RepositoryResult.NotFound -> return@runIo result
                    is RepositoryResult.Unavailable -> return@runIo result
                    is RepositoryResult.EndpointMismatch -> return@runIo result
                    is RepositoryResult.Failure -> return@runIo result
                }
                for ((key, value) in raw) {
                    val mint = try {
                        AssetMint(key)
                    } catch (_: IllegalArgumentException) {
                        return@runIo RepositoryResult.Failure("INVALID_RESPONSE", "Server returned an invalid asset mint.")
                    }
                    val reading = try {
                        ContractJson.decode<ReadingExact>("ReadingExact", value.toString())
                    } catch (_: Exception) {
                        return@runIo RepositoryResult.Failure("INVALID_RESPONSE", "Server returned an invalid price reading.")
                    }
                    collected[mint] = reading
                }
            }
            if (requested.any { it !in collected }) {
                return@runIo RepositoryResult.Unavailable("asset price")
            }
            RepositoryResult.Success(requested.associateWith { collected.getValue(it) })
        }
    }

    val repositories: DataRepositories = DataRepositories(
        squadrons = squadronRepository,
        proposals = proposalRepository,
        positions = positionRepository,
        risk = riskRepository,
        market = marketRepository,
    )

    private fun fetchValidatedOverview(multisig: Address): RepositoryResult<SquadronOverview> {
        val query = monthlySpendQuery()
        return when (val result = server.getModel<SquadronOverview>(
            shape = "SquadronOverview",
            path = "/v1/squadrons/${multisig.value}/overview$query",
            resource = "squadron overview",
        )) {
            is RepositoryResult.Success -> {
                val overview = result.value
                if (overview.snapshot.multisig != multisig) {
                    RepositoryResult.Failure("RESPONSE_MISMATCH", "Overview response belongs to another squadron.")
                } else if (overview.balances.any { b -> overview.snapshot.vaults.none { v -> v.index == b.vaultIndex && v.address == b.owner } }) {
                    RepositoryResult.Failure("RESPONSE_MISMATCH", "Overview balance does not belong to a squadron vault.")
                } else {
                    result
                }
            }
            else -> result
        }
    }

    private fun monthlySpendQuery(): String =
        monthlySpendUsd?.let { "?monthlySpendUsd=${URLEncoder.encode(it.value, Charsets.UTF_8.name())}" } ?: ""

    private suspend fun <T> runIo(block: () -> RepositoryResult<T>): RepositoryResult<T> =
        runInterruptible(ioDispatcher) {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            }
        }

    companion object {
        private const val MAX_PRICE_MINTS = 50

        internal fun isPendingProposal(proposal: ProposalView): Boolean =
            (!proposal.stale && (proposal.status == ProposalStatus.V_draft || proposal.status == ProposalStatus.V_active)) ||
                (proposal.status == ProposalStatus.V_approved && (proposal.kind != ProposalViewKind.V_config || !proposal.stale))

        internal fun healthFromFindings(findings: List<Finding>): SquadronListItemHealth = when {
            findings.any { it.verdict == FindingVerdict.V_stop } -> SquadronListItemHealth("danger")
            findings.any { it.verdict == FindingVerdict.V_review } -> SquadronListItemHealth("warn")
            else -> SquadronListItemHealth("ok")
        }

        internal fun fallbackHealthFromSnapshot(snapshot: SquadronSnapshot): SquadronListItemHealth {
            val voters = snapshot.members.count { it.vote }
            val executors = snapshot.members.count { it.execute }
            val soloVoterExecutor = snapshot.threshold == 1L && voters > 1 && snapshot.members.any { it.vote && it.execute }
            if (snapshot.configAuthority != null || soloVoterExecutor) {
                return SquadronListItemHealth("danger")
            }
            val majority = (voters + 1) / 2
            if (snapshot.timeLockSec == 0L || snapshot.rentCollector == null ||
                snapshot.threshold < majority.toLong() || executors == 0 || (executors == 1 && voters > 1)
            ) {
                return SquadronListItemHealth("warn")
            }
            return SquadronListItemHealth("ok")
        }
    }
}
