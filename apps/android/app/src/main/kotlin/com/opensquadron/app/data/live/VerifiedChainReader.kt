package com.opensquadron.app.data.live

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.accounts.AccountDecodeException
import opensquadron.chaincore.accounts.BatchAccount
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SpendingLimitAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.DecodeResult
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.core.createDecoderRegistry
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.decode.extra.SpendingLimitBaseline
import opensquadron.chaincore.decode.extra.registerExtraDecoders
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.decode.percolator.registerPercolator
import opensquadron.chaincore.decode.phoenix.PhoenixDecoder
import opensquadron.chaincore.decode.phoenix.decodeAllWithPhoenix
import opensquadron.chaincore.decode.phoenix.registerPhoenix
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DecodedActionMemo
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.LookupTable
import opensquadron.chaincore.model.Member
import opensquadron.chaincore.model.MemberKind
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskFlag
import opensquadron.chaincore.model.RiskFlagEnforcement
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.SpendingLimitPeriod
import opensquadron.chaincore.model.SpendingLimitView
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.model.SquadronSnapshotVaultsItem
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.model.VerifiedReadAccountsItem
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.rpc.RpcProtocolException
import opensquadron.chaincore.rpc.RpcResponseException
import opensquadron.chaincore.rpc.RpcTransportException
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.SquadsPda
import com.opensquadron.app.data.api.ProposalCursor
import com.opensquadron.app.data.api.ProposalHeader
import com.opensquadron.app.data.api.ProposalPage
import com.opensquadron.app.data.api.RepositoryResult

/** Default decoder registry for the phone: core + Jupiter Perps + Jupiter Swap (A-05b) + Percolator (A-05p) + Phoenix (A-20). */
internal fun createAppDecoderRegistry(): DecoderRegistry =
    createDecoderRegistry()
        .registerExtraDecoders()
        .registerPercolator()
        .registerPhoenix()

/** Optional hook for Squads config-transaction action decoding (supplied by chaincore extra decoders). */
fun interface ConfigTransactionDecoder {
    fun decode(transaction: ConfigTransactionAccount, multisig: MultisigAccount): DecodeResult
}

/** Verified config-transaction decoder receiving two-endpoint verified spending limits and mint metadata. */
internal fun interface VerifiedConfigTransactionDecoder {
    fun decode(
        transaction: ConfigTransactionAccount,
        multisig: MultisigAccount,
        spendingLimits: List<SpendingLimitView>,
        baseline: SpendingLimitBaseline,
        assets: Map<String, AssetRef>,
    ): DecodeResult
}

internal data class ExecutionCursor(
    val multisig: Address, val highest: U64, val next: U64, val minSlot: Long,
    val providers: List<String>, val commitment: String,
)

internal data class ExecutionPage(
    val multisig: Address,
    val highest: U64,
    val entries: List<ProposalView>,
    val scanned: Int,
    val absent: Int,
    val incomplete: List<U64>,
    val otherStatuses: Int,
    val next: ExecutionCursor?,
    val read: VerifiedRead,
)

internal object SquadsLivePda {
    private val prefix = "multisig".toByteArray(Charsets.UTF_8)
    private val spendingLimitSeed = "spending_limit".toByteArray(Charsets.UTF_8)

    fun multisig(createKey: String): String = Pda.findProgramAddress(
        listOf(prefix, prefix, Base58.address(createKey)),
        SquadsAccounts.PROGRAM_ID,
    ).first

    fun spendingLimit(multisig: String, createKey: String): String = Pda.findProgramAddress(
        listOf(prefix, Base58.address(multisig), spendingLimitSeed, Base58.address(createKey)),
        SquadsAccounts.PROGRAM_ID,
    ).first

    fun vault(multisig: String, index: Int): String = SquadsPda.vault(multisig, index).pubkey
    fun transaction(multisig: String, index: String): String = SquadsPda.transaction(multisig, index).pubkey
    fun proposal(multisig: String, index: String): String = SquadsPda.proposal(multisig, index).pubkey
}

private object AccountFilters {
    private val spendingLimitDisc = discriminator("SpendingLimit")
    private val proposalDisc = discriminator("Proposal")

    fun spendingLimits(multisig: String): JsonArray = filters(spendingLimitDisc, multisig)
    fun proposals(multisig: String): JsonArray = filters(proposalDisc, multisig)

    private fun discriminator(accountName: String): String {
        val hash = MessageDigest.getInstance("SHA-256")
            .digest("account:$accountName".toByteArray(Charsets.UTF_8))
            .copyOf(8)
        return Base58.encode(hash)
    }

    private fun filters(discriminatorB58: String, multisig: String): JsonArray = JsonArray(
        listOf(
            buildJsonObject {
                put("memcmp", buildJsonObject {
                    put("offset", 0)
                    put("bytesB58", discriminatorB58)
                })
            },
            buildJsonObject {
                put("memcmp", buildJsonObject {
                    put("offset", 8)
                    put("bytesB58", multisig)
                })
            },
        ),
    )
}

/**
 * Chain reads backed by `chaincore`: every Squads account, lookup table, and token metadata
 * account returned to the app is read from both independent RPC endpoints and compared byte for byte.
 *
 * A disagreement between the two endpoints always yields [RepositoryResult.EndpointMismatch].
 */
internal class VerifiedChainReader(
    private val rpc: SolanaRpc,
    private val commitment: String = "confirmed",
    private val decoderRegistry: DecoderRegistry = createAppDecoderRegistry(),
    private val configDecoder: ConfigTransactionDecoder? = null,
    private val verifiedConfigDecoder: VerifiedConfigTransactionDecoder? = null,
    private val maxProposals: Int = 50,
    private val maxScan: Int = 1000,
    private val maxVerifiedAccountsPerBatch: Int = 100,
) {
    init {
        require(commitment in setOf("confirmed", "finalized")) { "Verified reads require confirmed or finalized commitment" }
        require(maxProposals in 1..50) { "maxProposals must be between 1 and 50" }
        require(maxScan >= 1) { "maxScan must be positive" }
        require(maxVerifiedAccountsPerBatch in 3..100) { "Verified batch size must be between 3 and 100" }
    }

    fun loadSnapshot(
        multisig: Address,
        vaultIndexes: List<Int> = emptyList(),
        agentKeys: Set<Address> = emptySet(),
        memberLabels: Map<Address, String> = emptyMap(),
    ): RepositoryResult<SquadronSnapshot> = executeChain {
        val batch = readVerifiedBatch(listOf(multisig.value))
        val info = batch.accounts.single() ?: return@executeChain RepositoryResult.NotFound("squadron")
        val account = decodeValidatedMultisig(info, multisig)

        val limitViews = readVerifiedSpendingLimits(
            multisig = multisig,
            minContextSlot = info.slot,
            expectedEndpoints = batch.read.endpoints,
            receiptOut = null,
        )
        RepositoryResult.Success(buildSnapshot(info, account, limitViews, vaultIndexes, agentKeys, memberLabels))
    }

    fun loadProposal(multisig: Address, index: U64): RepositoryResult<ProposalView> = executeChain {
        val numericIndex = parsePositiveU64(index) ?: return@executeChain RepositoryResult.NotFound("proposal")
        val proposalPda = SquadsLivePda.proposal(multisig.value, index.value)
        val txPda = SquadsLivePda.transaction(multisig.value, index.value)
        val batch = readVerifiedBatch(listOf(multisig.value, proposalPda, txPda))
        val multisigInfo = batch.accounts[0] ?: return@executeChain RepositoryResult.NotFound("squadron")
        val multisigAccount = decodeValidatedMultisig(multisigInfo, multisig)
        val proposalInfo = batch.accounts[1] ?: return@executeChain RepositoryResult.NotFound("proposal")
        val txInfo = batch.accounts[2]
            ?: throw ChainDataException("MISSING_TRANSACTION", "Transaction account is missing for proposal ${index.value}.")

        val view = assembleProposal(
            multisig = multisig,
            multisigInfo = multisigInfo,
            multisigAccount = multisigAccount,
            index = index,
            numericIndex = numericIndex,
            proposalPda = proposalPda,
            txPda = txPda,
            proposalInfo = proposalInfo,
            txInfo = txInfo,
            baseRead = batch.read,
        )
        RepositoryResult.Success(view)
    }

    internal fun loadBatchPage(binding: BatchBinding, first: Long): BatchRead {
        try {
            require(rpc.hasIndependentEndpoints())
            rpc.verifyMainnet()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            return BatchRead.Problem(BatchProblem.Network)
        }
        val view = binding.proposal
        val reader = BatchPageReader(
            binding, read = { keys, floor -> readVerifiedBatch(keys, floor) },
            verifyParent = { rows -> checkedBatchParent(binding, rows) },
            decode = { items, vault, floor, receipts ->
                val all = items.flatten()
                val metadataPrograms = setOf(Programs.TOKEN, Programs.TOKEN_2022, Programs.ATA,
                    JupiterSwap.PROGRAM, PercolatorDecoder.PROGRAM)
                val candidates = all.filter { it.programId.value in metadataPrograms }.flatMap { ix ->
                    if (ix.programId.value == JupiterSwap.PROGRAM) ix.keys.take(13) else ix.keys
                }.map { it.pubkey }.distinct()
                if (candidates.size > 50) throw BatchReadFailure(BatchRead.Problem(BatchProblem.TooLarge))
                val tokens = resolveVerifiedTokenMetadata(all, floor, view.read.endpoints, receipts)
                items.map { instructions ->
                    // An initialization in one child cannot establish an owner in any other.
                    val portfolios = resolveVerifiedPercolatorPortfolios(instructions, floor, view.read.endpoints, receipts)
                    decoderRegistry.decodeAllWithPhoenix(instructions, tokens.copy(vault = vault,
                        percolatorPortfolioOwners = portfolios, requireVerifiedPortfolioOwners = true))
                }
            },
        )
        return try {
            when (val result = executeChain { RepositoryResult.Success(reader.load(first)) }) {
                is RepositoryResult.Success -> result.value
                is RepositoryResult.EndpointMismatch -> BatchRead.Problem(BatchProblem.Disagreement)
                is RepositoryResult.Failure -> when (result.code) {
                    "INVALID_ACCOUNT", "PDA_MISMATCH", "DECODE_ERROR", "INVALID_DATA", "STALE_CONTEXT" ->
                        BatchRead.Problem(BatchProblem.Changed)
                    else -> BatchRead.Problem(BatchProblem.Unavailable)
                }
                else -> BatchRead.Problem(BatchProblem.Unavailable)
            }
        } catch (invalid: BatchReadFailure) {
            invalid.problem
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            BatchRead.Problem(BatchProblem.Unavailable)
        }
    }

    private fun checkedBatchParent(binding: BatchBinding, rows: ReadVerifiedResult): BatchAccount {
        val view = binding.proposal
        val ms = requireNotNull(rows.accounts[0])
        val proposal = requireNotNull(rows.accounts[1])
        val tx = requireNotNull(rows.accounts[2])
        val roster = executionRoster(ms, view.multisig)
        val fresh = assembleProposal(
            view.multisig, ms, roster, view.index, BigInteger(view.index.value),
            view.pdas.proposal.value, view.pdas.transaction.value, proposal, tx,
            rows.read.copy(accounts = rows.read.accounts.take(3)), strictDescriptors = true,
        )
        fun permitted(mask: Int) = roster.members.filter { (it.permissions.mask and mask) != 0 }.map { Address(it.key) }
        // BatchPageReader checked the new hashes, endpoint order and slot floor. Compare
        // every displayed field too, including vote arrays and current role assignments.
        val actual = BatchBinding(fresh.copy(read = view.read), roster.members.map { Address(it.key) }.toSet(),
            permitted(2), permitted(4), roster.timeLock)
        if (actual != binding) throw BatchReadFailure(BatchRead.Problem(BatchProblem.Changed))
        return SquadsAccounts.decode(tx.owner.value, decodeBase64Exact(tx.dataB64), "Batch") as BatchAccount
    }

    fun loadProposals(multisig: Address): RepositoryResult<List<ProposalView>> = executeChain {
        val initial = readVerifiedBatch(listOf(multisig.value))
        val multisigInfo = initial.accounts.single() ?: return@executeChain RepositoryResult.NotFound("squadron")
        val multisigAccount = decodeValidatedMultisig(multisigInfo, multisig)
        val highest = BigInteger(multisigAccount.transactionIndex)
        if (highest == BigInteger.ZERO) return@executeChain RepositoryResult.Success(emptyList())

        val discoveredIndexes = discoverProposalIndexes(multisig, highest, multisigInfo.slot)
        if (discoveredIndexes.isEmpty()) return@executeChain RepositoryResult.Success(emptyList())

        val views = mutableListOf<ProposalView>()
        val proposalsPerBatch = maxOf(1, (maxVerifiedAccountsPerBatch - 1) / 2)
        var offset = 0
        while (offset < discoveredIndexes.size && views.size < maxProposals) {
            val take = minOf(proposalsPerBatch, maxProposals - views.size, discoveredIndexes.size - offset)
            val page = discoveredIndexes.subList(offset, offset + take)
            offset += take

            val pdas = page.map { idx ->
                Triple(idx, SquadsLivePda.proposal(multisig.value, idx.value), SquadsLivePda.transaction(multisig.value, idx.value))
            }
            val addresses = buildList(1 + pdas.size * 2) {
                add(multisig.value)
                for ((_, pPda, tPda) in pdas) {
                    add(pPda)
                    add(tPda)
                }
            }
            val batch = readVerifiedBatch(addresses, minContextSlot = multisigInfo.slot)
            val currentMultisigInfo = batch.accounts[0]
                ?: throw ChainDataException("MISSING_MULTISIG", "Multisig account disappeared during verified read.")
            val currentMultisig = decodeValidatedMultisig(currentMultisigInfo, multisig)
            val multisigReceipt = batch.read.accounts[0]

            for (i in pdas.indices) {
                val (idx, pPda, tPda) = pdas[i]
                val pInfo = batch.accounts[1 + 2 * i] ?: continue // Closed between discovery and verification.
                val tInfo = batch.accounts[2 + 2 * i]
                    ?: throw ChainDataException("MISSING_TRANSACTION", "Transaction account is missing for proposal ${idx.value}.")
                val scopedRead = VerifiedRead(
                    accounts = listOf(multisigReceipt, batch.read.accounts[1 + 2 * i], batch.read.accounts[2 + 2 * i]),
                    endpoints = batch.read.endpoints,
                    match = true,
                )
                views.add(
                    assembleProposal(
                        multisig = multisig,
                        multisigInfo = currentMultisigInfo,
                        multisigAccount = currentMultisig,
                        index = idx,
                        numericIndex = BigInteger(idx.value),
                        proposalPda = pPda,
                        txPda = tPda,
                        proposalInfo = pInfo,
                        txInfo = tInfo,
                        baseRead = scopedRead,
                    ),
                )
            }
        }
        RepositoryResult.Success(views)
    }

    /**
     * Walk explicit transaction numbers. A closed pair leaves a gap, never a reason to stop paging.
     * The cursor holds the first page's high-water mark. A refresh starts a new walk.
     */
    fun loadExecutions(
        multisig: Address, cursor: ExecutionCursor? = null, pageSize: Int = 20,
    ): RepositoryResult<ExecutionPage> = executeChain {
        require(pageSize in 1..49)
        require(rpc.hasIndependentEndpoints())
        require(cursor == null || (cursor.multisig == multisig && cursor.commitment == commitment))
        rpc.verifyMainnet()
        when (val chunk = readPairChunk(multisig, cursor, pageSize, executionsOnly = true)) {
            is RepositoryResult.Success -> RepositoryResult.Success(chunk.value.page)
            is RepositoryResult.EndpointMismatch -> chunk
            is RepositoryResult.Failure -> chunk
            is RepositoryResult.NotFound -> chunk
            is RepositoryResult.Unavailable -> chunk
        }
    }

    /**
     * Scan a bounded range, not a bounded count of surviving accounts. This does not depend on
     * getProgramAccounts, the legacy 1,000-index scan, or the optional server. A cursor is only
     * reusable with the same roster bytes. New settings or a new head require a fresh walk.
     */
    fun loadProposalPage(
        multisig: Address,
        cursor: ProposalCursor? = null,
        agentKeys: Set<Address> = emptySet(),
        memberLabels: Map<Address, String> = emptyMap(),
    ): RepositoryResult<ProposalPage> = executeChain {
        require(rpc.hasIndependentEndpoints())
        require(cursor == null || (cursor.multisig == multisig && cursor.commitment == commitment))
        rpc.verifyMainnet()
        var position = cursor?.let {
            ExecutionCursor(it.multisig, it.highest, it.next, it.minSlot, it.providers, it.commitment)
        }
        var headerHash = cursor?.headerHash
        val rows = mutableListOf<ProposalView>()
        val incomplete = mutableListOf<U64>()
        var scanned = 0
        var absent = 0
        var chunk: PairChunk
        do {
            if (Thread.currentThread().isInterrupted) throw CancellationException("RPC read cancelled")
            chunk = when (val result = readPairChunk(
                multisig, position, maxProposals - scanned, executionsOnly = false, expectedHash = headerHash,
            )) {
                is RepositoryResult.Success -> result.value
                is RepositoryResult.EndpointMismatch -> return@executeChain result
                is RepositoryResult.Failure -> return@executeChain result
                is RepositoryResult.NotFound -> return@executeChain result
                is RepositoryResult.Unavailable -> return@executeChain result
            }
            val page = chunk.page
            rows.addAll(page.entries)
            incomplete.addAll(page.incomplete)
            scanned += page.scanned
            absent += page.absent
            headerHash = page.read.accounts.first().dataHash
            position = page.next
        } while (position != null && scanned < maxProposals)

        val latest = chunk.roster
        val last = chunk.page
        val header = ProposalHeader(
            multisig, last.highest, U64(latest.staleTransactionIndex), latest.threshold.toLong(),
            latest.timeLock, rosterMembers(latest, agentKeys, memberLabels),
            last.read.copy(accounts = listOf(last.read.accounts.first())),
        )
        val next = position?.let {
            ProposalCursor(it.multisig, it.highest, it.next, it.minSlot, it.providers, it.commitment, header.receipt.dataHash)
        }
        RepositoryResult.Success(ProposalPage(
            header, cursor?.next ?: last.highest, rows, scanned, absent, incomplete, next,
        ))
    }

    private data class PairChunk(val page: ExecutionPage, val roster: MultisigAccount)

    // Every RPC batch has its own confirmed roster and at most 49 proposal/transaction pairs.
    private fun readPairChunk(
        multisig: Address, cursor: ExecutionCursor?, pageSize: Int,
        executionsOnly: Boolean, expectedHash: String? = null,
    ): RepositoryResult<PairChunk> = executeChain {
        var pinned = expectedHash
        val start = cursor ?: run {
            val initial = readVerifiedBatch(listOf(multisig.value))
            val info = initial.accounts.single() ?: return@executeChain RepositoryResult.NotFound("squadron")
            val roster = executionRoster(info, multisig)
            val highest = U64(roster.transactionIndex)
            if (highest.value == "0") return@executeChain RepositoryResult.Success(PairChunk(ExecutionPage(
                multisig, highest, emptyList(), 0, 0, emptyList(), 0, null, initial.read,
            ), roster))
            if (!executionsOnly) pinned = initial.read.accounts.first().dataHash
            ExecutionCursor(multisig, highest, highest, info.slot, initial.read.endpoints, commitment)
        }
        val high = requireNotNull(parsePositiveU64(start.highest))
        val upper = requireNotNull(parsePositiveU64(start.next))
        require(upper <= high && start.minSlot >= 0)
        val count = minOf(pageSize, (maxVerifiedAccountsPerBatch - 1) / 2)
        val numbers = (0 until count).map { upper - it.toBigInteger() }.filter { it.signum() > 0 }
        val ids = numbers.map { U64(it.toString()) }
        val addresses = buildList {
            add(multisig.value)
            for (index in ids) {
                add(SquadsLivePda.proposal(multisig.value, index.value))
                add(SquadsLivePda.transaction(multisig.value, index.value))
            }
        }
        val batch = readVerifiedBatch(addresses, minContextSlot = start.minSlot)
        val ms = batch.accounts.first() ?: return@executeChain RepositoryResult.NotFound("squadron")
        val latest = executionRoster(ms, multisig)
        if (batch.read.endpoints != start.providers || latest.transactionIndex.toBigInteger() < high) {
            throw ChainDataException("STALE_CONTEXT", "The provider pair or squadron history changed.")
        }

        if (!executionsOnly && (batch.read.accounts.first().dataHash != pinned || latest.transactionIndex != start.highest.value)) {
            throw ChainDataException("CHANGED_HEADER", "Refresh to read the updated squadron.")
        }
        val views = mutableListOf<ProposalView>()
        val incomplete = mutableListOf<U64>()
        var absent = 0
        var other = 0
        for ((i, index) in ids.withIndex()) {
            if (Thread.currentThread().isInterrupted) throw CancellationException("RPC read cancelled")
            val offset = 1 + i * 2
            val proposal = batch.accounts[offset]
            val tx = batch.accounts[offset + 1]
            if (proposal == null && tx == null) {
                absent++
                continue
            }
            if (proposal == null || tx == null) {
                incomplete.add(index)
                continue
            }
            val record = decodeValidatedProposal(proposal, multisig, high)
            if (record.transactionIndex != index.value ||
                record.bump != SquadsPda.proposal(multisig.value, index.value).bump) {
                throw ChainDataException("PDA_MISMATCH", "Proposal number or bump differs from its address.")
            }
            if (executionsOnly && record.status !is StoredProposalStatus.Executed) {
                other++
                continue
            }
            val scoped = batch.read.copy(accounts = listOf(
                batch.read.accounts.first(), batch.read.accounts[offset], batch.read.accounts[offset + 1],
            ))
            val decoded = executeChain {
                RepositoryResult.Success(assembleProposal(multisig, ms, latest, index, numbers[i],
                    addresses[offset], addresses[offset + 1], proposal, tx, scoped, strictDescriptors = true))
            }
            when (decoded) {
                is RepositoryResult.Success -> views.add(decoded.value)
                is RepositoryResult.EndpointMismatch -> return@executeChain decoded
                is RepositoryResult.Failure -> {
                    if (decoded.code in setOf("PDA_MISMATCH", "INVALID_ACCOUNT", "STALE_CONTEXT", "RPC_PROTOCOL") ||
                        (!executionsOnly && decoded.code.startsWith("RPC_"))) {
                        return@executeChain decoded
                    }
                    incomplete.add(index)
                }
                is RepositoryResult.Unavailable -> {
                    if (!executionsOnly) return@executeChain decoded
                    incomplete.add(index)
                }
                is RepositoryResult.NotFound -> incomplete.add(index)
            }
        }
        val following = numbers.last() - BigInteger.ONE
        val next = if (following.signum() == 0) null else start.copy(next = U64(following.toString()), minSlot = ms.slot)
        val ordered = if (executionsOnly) {
            views.sortedWith(compareByDescending<ProposalView> { it.statusAt }.thenByDescending { it.index.value.toBigInteger() })
        } else views
        RepositoryResult.Success(PairChunk(
            ExecutionPage(multisig, start.highest, ordered, ids.size, absent, incomplete, other, next, batch.read),
            latest,
        ))
    }

    private fun executionRoster(info: AccountInfo, id: Address): MultisigAccount {
        val roster = decodeValidatedMultisig(info, id)
        if (GovernancePda.multisig(roster.createKey).bump != roster.bump) {
            throw ChainDataException("PDA_MISMATCH", "Squadron bump differs from the derived address.")
        }
        return roster
    }

    private fun discoverProposalIndexes(multisig: Address, highest: BigInteger, minSlot: Long): List<U64> {
        val gpaRows = try {
            rpc.getProgramAccounts(
                programId = SquadsAccounts.PROGRAM_ID,
                filters = AccountFilters.proposals(multisig.value),
                commitment = commitment,
                minContextSlot = minSlot,
            )
        } catch (_: RpcResponseException) {
            null
        } catch (_: RpcTransportException) {
            null
        }

        if (gpaRows != null) {
            val found = mutableListOf<BigInteger>()
            val seen = mutableSetOf<BigInteger>()
            for (element in gpaRows) {
                val info = ContractJson.decode<AccountInfo>("AccountInfo", element.toString())
                if (info.slot < minSlot) {
                    throw ChainDataException("STALE_CONTEXT", "Discovered proposal precedes multisig context slot.")
                }
                val proposal = decodeValidatedProposal(info, multisig, highest)
                val idx = BigInteger(proposal.transactionIndex)
                if (!seen.add(idx)) {
                    throw ChainDataException("INVALID_ACCOUNT", "Duplicate proposal accounts returned.")
                }
                if (idx <= highest) found.add(idx)
            }
            return found.sortedDescending().take(maxProposals).map { U64(it.toString()) }
        }

        // Fallback when an RPC provider disables getProgramAccounts: bounded descending index walk.
        val indexes = mutableListOf<U64>()
        var cursor = highest
        var scanned = 0
        while (cursor >= BigInteger.ONE && indexes.size < maxProposals && scanned < maxScan) {
            val batch = mutableListOf<BigInteger>()
            while (cursor >= BigInteger.ONE && batch.size < 100 && scanned < maxScan) {
                batch.add(cursor)
                cursor = cursor.subtract(BigInteger.ONE)
                scanned++
            }
            val addresses = batch.map { SquadsLivePda.proposal(multisig.value, it.toString()) }
            val accounts = rpc.getAccounts(addresses, commitment = commitment, minContextSlot = minSlot)
            if (accounts.size != batch.size) {
                throw ChainDataException("RPC_PROTOCOL", "Discovery account count mismatch.")
            }
            for (i in batch.indices) {
                val item = accounts[i]
                if (item is JsonNull) continue
                val info = ContractJson.decode<AccountInfo>("AccountInfo", item.toString())
                if (info.address.value != addresses[i] || info.slot < minSlot) {
                    throw ChainDataException("RPC_PROTOCOL", "Discovery account address or slot mismatch.")
                }
                val proposal = decodeValidatedProposal(info, multisig, highest)
                indexes.add(U64(proposal.transactionIndex))
                if (indexes.size == maxProposals) break
            }
        }
        return indexes
    }

    private fun assembleProposal(
        multisig: Address,
        multisigInfo: AccountInfo,
        multisigAccount: MultisigAccount,
        index: U64,
        numericIndex: BigInteger,
        proposalPda: String,
        txPda: String,
        proposalInfo: AccountInfo,
        txInfo: AccountInfo,
        baseRead: VerifiedRead,
        strictDescriptors: Boolean = false,
    ): ProposalView {
        val highest = BigInteger(multisigAccount.transactionIndex)
        val proposal = decodeValidatedProposal(proposalInfo, multisig, highest)
        if (proposal.transactionIndex != index.value || proposalInfo.address.value != proposalPda) {
            throw ChainDataException("PDA_MISMATCH", "Proposal account does not match index ${index.value}.")
        }
        if (txInfo.executable || txInfo.owner.value != SquadsAccounts.PROGRAM_ID || txInfo.address.value != txPda) {
            throw ChainDataException("INVALID_ACCOUNT", "Transaction account owner or address is invalid.")
        }

        val txBytes = decodeBase64Exact(txInfo.dataB64)
        val storedTx = SquadsAccounts.decode(txInfo.owner.value, txBytes)
        if (storedTx is BatchAccount) {
            if (GovernancePda.multisig(multisigAccount.createKey).bump != multisigAccount.bump ||
                SquadsPda.proposal(multisig.value, index.value).bump != proposal.bump ||
                listOf(proposal.approved, proposal.rejected, proposal.cancelled).any { it.toSet().size != it.size } ||
                proposal.approved.intersect(proposal.rejected.toSet()).isNotEmpty()
            ) throw ChainDataException("INVALID_ACCOUNT", "Batch proposal or voter record is invalid.")
        }
        if (strictDescriptors || storedTx is BatchAccount) {
            val bump = SquadsPda.transaction(multisig.value, index.value).bump
            val valid = when (storedTx) {
                is ConfigTransactionAccount -> storedTx.bump == bump
                is VaultTransactionAccount -> storedTx.bump == bump &&
                    storedTx.vaultBump == SquadsPda.vault(multisig.value, storedTx.vaultIndex).bump
                is BatchAccount -> storedTx.bump == bump &&
                    storedTx.vaultBump == SquadsPda.vault(multisig.value, storedTx.vaultIndex).bump
                else -> false
            }
            if (!valid) throw ChainDataException("PDA_MISMATCH", "Transaction or vault descriptor is invalid.")
        }
        val kind: ProposalViewKind
        val creator: Address
        val vaultIndex: Long?
        val extraReceipts = mutableListOf<VerifiedReadAccountsItem>()
        var innerMessageB64: String? = null
        val actions: List<opensquadron.chaincore.model.DecodedAction>
        val flags = mutableListOf<RiskFlag>()
        val memo: String?

        when (storedTx) {
            is VaultTransactionAccount -> {
                if (storedTx.multisig != multisig.value || storedTx.index != index.value) {
                    throw ChainDataException("PDA_MISMATCH", "Vault transaction does not match multisig or index.")
                }
                kind = ProposalViewKind.V_vault
                creator = Address(storedTx.creator)
                vaultIndex = storedTx.vaultIndex.toLong()
                val minSlot = maxOf(multisigInfo.slot, proposalInfo.slot, txInfo.slot)

                val lookupTables = resolveVerifiedLookupTables(
                    storedTx.message.addressTableLookups.map { it.accountKey }.distinct(),
                    minContextSlot = minSlot,
                    expectedEndpoints = baseRead.endpoints,
                    receiptOut = extraReceipts,
                )
                val vault = SquadsLivePda.vault(multisig.value, storedTx.vaultIndex)
                val squadronKeys = buildSet {
                    add(vault)
                    add(multisig.value)
                    add(txPda)
                    add(proposalPda)
                    for (i in storedTx.ephemeralSignerBumps.indices) {
                        add(SquadsPda.ephemeral(txPda, i).pubkey)
                    }
                }
                val instructions = StoredMessages.decompile(storedTx.message, lookupTables)
                val decodeContext = resolveVerifiedDecodeContext(
                    instructions = instructions,
                    vault = vault,
                    squadronKeys = squadronKeys,
                    minContextSlot = minSlot,
                    expectedEndpoints = baseRead.endpoints,
                    receiptOut = extraReceipts,
                )
                val decoded = decoderRegistry.decodeAllWithPhoenix(instructions, decodeContext)
                actions = decoded.actions
                flags.addAll(decoded.flags)
                memo = decoded.actions.filterIsInstance<DecodedActionMemo>().firstOrNull()?.detail
                innerMessageB64 = Base64.getEncoder().encodeToString(MessageCodec.compact(storedTx.message))
            }
            is ConfigTransactionAccount -> {
                if (storedTx.multisig != multisig.value || storedTx.index != index.value) {
                    throw ChainDataException("PDA_MISMATCH", "Config transaction does not match multisig or index.")
                }
                kind = ProposalViewKind.V_config
                creator = Address(storedTx.creator)
                vaultIndex = null
                memo = null
                val creatorMember = multisigAccount.members.find { it.key == storedTx.creator }
                val agentCreatorFlag = if (creatorMember != null && isInitiateOnly(creatorMember.permissions.mask)) {
                    RiskFlag(
                        code = RiskCode.V_AGENT_CONFIG_PROPOSAL,
                        severity = Severity.V_danger,
                        enforcement = RiskFlagEnforcement.V_advisory,
                        evidence = mapOf(
                            "creator" to storedTx.creator,
                            "permissions" to "Initiate only",
                        ),
                    )
                } else {
                    null
                }
                if (verifiedConfigDecoder != null) {
                    val minSlot = maxOf(multisigInfo.slot, proposalInfo.slot, txInfo.slot)
                    val (spendingLimits, baseline) = loadConfigSpendingLimits(
                        multisig = multisig,
                        minContextSlot = minSlot,
                        expectedEndpoints = baseRead.endpoints,
                        receiptOut = extraReceipts,
                    )
                    val assets = resolveVerifiedConfigMints(
                        spendingLimits = spendingLimits,
                        configActions = storedTx.actions,
                        minContextSlot = minSlot,
                        expectedEndpoints = baseRead.endpoints,
                        receiptOut = extraReceipts,
                    )
                    val decoded = verifiedConfigDecoder.decode(
                        transaction = storedTx,
                        multisig = multisigAccount,
                        spendingLimits = spendingLimits,
                        baseline = baseline,
                        assets = assets,
                    )
                    actions = decoded.actions
                    flags.addAll(decoded.flags)
                    if (agentCreatorFlag != null && flags.none { it.code == RiskCode.V_AGENT_CONFIG_PROPOSAL }) {
                        flags.add(agentCreatorFlag)
                    }
                } else if (configDecoder != null) {
                    val decoded = configDecoder.decode(storedTx, multisigAccount)
                    actions = decoded.actions
                    flags.addAll(decoded.flags)
                    if (agentCreatorFlag != null && flags.none { it.code == RiskCode.V_AGENT_CONFIG_PROPOSAL }) {
                        flags.add(agentCreatorFlag)
                    }
                } else {
                    if (agentCreatorFlag != null) flags.add(agentCreatorFlag)
                    actions = emptyList()
                    flags.add(
                        RiskFlag(
                            code = RiskCode.V_UNKNOWN_PROGRAM,
                            severity = Severity.V_danger,
                            enforcement = RiskFlagEnforcement.V_advisory,
                            evidence = mapOf(
                                "kind" to "config",
                                "reason" to "Config actions have not been decoded",
                            ),
                        ),
                    )
                }
            }
            is BatchAccount -> {
                if (storedTx.multisig != multisig.value || storedTx.index != index.value) {
                    throw ChainDataException("PDA_MISMATCH", "Batch transaction does not match multisig or index.")
                }
                kind = ProposalViewKind.V_batch
                creator = Address(storedTx.creator)
                vaultIndex = storedTx.vaultIndex.toLong()
                memo = null
                actions = emptyList()
                flags.add(
                    RiskFlag(
                        code = RiskCode.V_UNKNOWN_PROGRAM,
                        severity = Severity.V_danger,
                        enforcement = RiskFlagEnforcement.V_advisory,
                        evidence = mapOf(
                            "kind" to "batch",
                            "reason" to "Batch actions have not been decoded",
                        ),
                    ),
                )
            }
            else -> throw ChainDataException("UNSUPPORTED_TRANSACTION", "Unexpected Squads account type at transaction PDA.")
        }

        val (status, statusAt) = mapStatus(proposal.status)
        val stale = numericIndex <= BigInteger(multisigAccount.staleTransactionIndex)
        val voters = multisigAccount.members.count { (it.permissions.mask and 2) != 0 }
        val rejectCutoff = (voters - multisigAccount.threshold + 1).toLong()
        if (rejectCutoff < 1L || multisigAccount.threshold < 1) {
            throw ChainDataException("INVALID_ACCOUNT", "Invalid multisig voting threshold.")
        }
        val executableAt = if (status == ProposalStatus.V_approved && !(kind == ProposalViewKind.V_config && stale)) {
            val unlockMs = BigInteger.valueOf(statusAt).add(BigInteger.valueOf(multisigAccount.timeLock).multiply(BigInteger.valueOf(1000L)))
            if (unlockMs > MAX_UNIX_MS) throw ChainDataException("INVALID_ACCOUNT", "Proposal time lock exceeds safe range.")
            unlockMs.toLong()
        } else {
            null
        }

        val allReceipts = LinkedHashMap<String, VerifiedReadAccountsItem>()
        for (item in baseRead.accounts + extraReceipts) {
            allReceipts.putIfAbsent(item.address.value, item)
        }
        val verifiedRead = VerifiedRead(
            accounts = allReceipts.values.toList(),
            endpoints = baseRead.endpoints,
            match = true,
        )

        return ProposalView(
            multisig = multisig,
            index = index,
            kind = kind,
            status = status,
            stale = stale,
            statusAt = statusAt,
            executableAt = executableAt,
            threshold = multisigAccount.threshold.toLong(),
            rejectCutoff = rejectCutoff,
            approved = proposal.approved.map(::Address),
            rejected = proposal.rejected.map(::Address),
            cancelled = proposal.cancelled.map(::Address),
            creator = creator,
            vaultIndex = vaultIndex,
            memo = memo,
            actions = actions,
            flags = flags,
            read = verifiedRead,
            pdas = ProposalViewPdas(transaction = Address(txPda), proposal = Address(proposalPda)),
            innerMessageB64 = innerMessageB64,
        )
    }

    private fun resolveVerifiedLookupTables(
        tableAddresses: List<String>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): List<AddressLookupTable> {
        if (tableAddresses.isEmpty()) return emptyList()
        val verified = readVerifiedChunks(tableAddresses, minContextSlot = minContextSlot, expectedEndpoints = expectedEndpoints)
        receiptOut.addAll(verified.read.accounts)
        return verified.accounts.mapIndexed { i, account ->
            val info = account
                ?: throw ChainDataException("MISSING_LOOKUP_TABLE", "Lookup table ${tableAddresses[i]} does not exist.")
            val infoJson = ContractJson.encodeToElement(info).jsonObject
            val decodedJson = LookupTables.decode(infoJson)
            val table = ContractJson.decode<LookupTable>("LookupTable", decodedJson.toString())
            AddressLookupTable(table.address.value, table.addresses.map { it.value })
        }
    }

    private fun resolveVerifiedDecodeContext(
        instructions: List<Ix>,
        vault: String,
        squadronKeys: Set<String>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): DecodeContext {
        val tokenContext = resolveVerifiedTokenMetadata(
            instructions = instructions,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
            receiptOut = receiptOut,
        )
        val portfolioOwners = resolveVerifiedPercolatorPortfolios(
            instructions = instructions,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
            receiptOut = receiptOut,
        )
        return tokenContext.copy(
            vault = vault,
            percolatorPortfolioOwners = portfolioOwners,
            requireVerifiedPortfolioOwners = true,
            squadronKeys = squadronKeys,
        )
    }

    private fun resolveVerifiedPercolatorPortfolios(
        instructions: List<Ix>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): Map<String, String> {
        val inTxInitializedOwners = linkedMapOf<String, String>()
        val portfoliosToVerify = linkedSetOf<String>()
        for (ix in instructions) {
            if (ix.programId.value != PercolatorDecoder.PROGRAM) continue
            val bytes = try {
                decodeBase64Exact(ix.dataB64)
            } catch (_: Exception) {
                continue
            }
            if (bytes.isEmpty()) continue
            val op = bytes[0].toInt() and 0xff
            when (op) {
                5 -> {
                    if (bytes.size == 1 && ix.keys.size == 3 &&
                        ix.keys[0].pubkey.value == PercolatorDecoder.DEX &&
                        !ix.keys[0].isSigner && ix.keys[0].isWritable &&
                        !ix.keys[1].isSigner && ix.keys[1].isWritable &&
                        ix.keys[2].isSigner && !ix.keys[2].isWritable &&
                        ix.keys[1].pubkey.value !in portfoliosToVerify
                    ) {
                        inTxInitializedOwners.putIfAbsent(ix.keys[1].pubkey.value, ix.keys[2].pubkey.value)
                    }
                }
                11 -> {
                    if (ix.keys.size == 6) {
                        portfoliosToVerify.add(ix.keys[2].pubkey.value)
                        portfoliosToVerify.add(ix.keys[4].pubkey.value)
                    }
                }
                19 -> {
                    if (ix.keys.size == 3) {
                        portfoliosToVerify.add(ix.keys[0].pubkey.value)
                    }
                }
            }
        }
        if (portfoliosToVerify.isEmpty()) return emptyMap()

        val addresses = portfoliosToVerify.toList()
        val verified = readVerifiedChunks(
            addresses = addresses,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
        )
        receiptOut.addAll(verified.read.accounts)

        val owners = linkedMapOf<String, String>()
        for (i in addresses.indices) {
            val address = addresses[i]
            val info = verified.accounts[i]
            if (info != null) {
                val owner = PercolatorDecoder.parsePortfolioOwner(
                    programOwner = info.owner.value,
                    executable = info.executable,
                    data = decodeBase64Exact(info.dataB64),
                )
                if (owner != null) {
                    owners[address] = owner
                }
            } else {
                inTxInitializedOwners[address]?.let { owners[address] = it }
            }
        }
        return owners
    }

    private fun readVerifiedSpendingLimits(
        multisig: Address,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>?,
    ): List<SpendingLimitView> {
        val raw = try {
            rpc.readVerifiedProgramAccounts(
                programId = SquadsAccounts.PROGRAM_ID,
                filters = AccountFilters.spendingLimits(multisig.value),
                commitment = commitment,
                minContextSlot = minContextSlot,
            )
        } catch (mismatch: VerificationMismatchException) {
            throw EndpointMismatchStop(decodeMismatchRead(mismatch.read))
        }
        val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        if (!result.read.match || result.read.endpoints != expectedEndpoints) {
            throw EndpointMismatchStop(result.read.copy(match = false))
        }
        val limitAddresses = result.accounts.map { account ->
            val info = account
                ?: throw ChainDataException("INVALID_ACCOUNT", "Null account in verified spending limit enumeration.")
            info.address.value
        }
        if (limitAddresses.distinct().size != limitAddresses.size) {
            throw ChainDataException("INVALID_ACCOUNT", "Duplicate spending limit accounts returned.")
        }
        if (limitAddresses.isEmpty()) return emptyList()
        val verifiedLimits = readVerifiedChunks(
            addresses = limitAddresses,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
        )
        receiptOut?.addAll(verifiedLimits.read.accounts)
        return verifiedLimits.accounts.mapIndexed { i, limitInfo ->
            val info = limitInfo
                ?: throw ChainDataException("INVALID_ACCOUNT", "Spending limit ${limitAddresses[i]} disappeared during verification.")
            decodeValidatedSpendingLimit(info, multisig)
        }.sortedBy { it.address.value }
    }

    private fun loadConfigSpendingLimits(
        multisig: Address,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): Pair<List<SpendingLimitView>, SpendingLimitBaseline> = try {
        val limits = readVerifiedSpendingLimits(
            multisig = multisig,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
            receiptOut = receiptOut,
        )
        limits to SpendingLimitBaseline.Verified
    } catch (mismatch: EndpointMismatchStop) {
        throw mismatch
    } catch (mismatch: VerificationMismatchException) {
        throw EndpointMismatchStop(decodeMismatchRead(mismatch.read))
    } catch (_: RpcResponseException) {
        emptyList<SpendingLimitView>() to SpendingLimitBaseline.Unknown
    } catch (_: RpcTransportException) {
        emptyList<SpendingLimitView>() to SpendingLimitBaseline.Unknown
    } catch (_: RpcProtocolException) {
        emptyList<SpendingLimitView>() to SpendingLimitBaseline.Unknown
    }

    private fun resolveVerifiedConfigMints(
        spendingLimits: List<SpendingLimitView>,
        configActions: List<StoredConfigAction>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): Map<String, AssetRef> {
        val tokenProgramSet = setOf(Programs.TOKEN, Programs.TOKEN_2022)
        val mintAddresses = buildSet {
            for (limit in spendingLimits) {
                if (limit.mint.value != "SOL" && limit.mint.value != Programs.SYSTEM) {
                    add(limit.mint.value)
                }
            }
            for (action in configActions) {
                if (action is StoredConfigAction.AddSpendingLimit && action.mint != Programs.SYSTEM) {
                    add(action.mint)
                }
            }
        }.toList()
        if (mintAddresses.isEmpty()) return emptyMap()
        val verified = readVerifiedChunks(
            addresses = mintAddresses,
            minContextSlot = minContextSlot,
            expectedEndpoints = expectedEndpoints,
        )
        receiptOut.addAll(verified.read.accounts)
        val assets = linkedMapOf<String, AssetRef>()
        for (info in verified.accounts) {
            if (info == null || info.owner.value !in tokenProgramSet) continue
            val data = decodeBase64Exact(info.dataB64)
            if (data.size >= 82 && (data[45].toInt() and 0xff) == 1) {
                val decimals = (data[44].toInt() and 0xff).toLong()
                val symbol = if (info.address.value == PercolatorDecoder.USDC_MINT) "USDC" else null
                assets[info.address.value] = AssetRef(mint = AssetMint(info.address.value), symbol = symbol, decimals = decimals)
            }
        }
        return assets
    }

    private fun resolveVerifiedTokenMetadata(
        instructions: List<Ix>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
        receiptOut: MutableList<VerifiedReadAccountsItem>,
    ): DecodeContext {
        val tokenProgramSet = setOf(Programs.TOKEN, Programs.TOKEN_2022)
        val ignoredPrograms = setOf(
            Programs.SYSTEM,
            Programs.TOKEN,
            Programs.TOKEN_2022,
            Programs.ATA,
            Programs.COMPUTE,
            Programs.BPF_UPGRADEABLE_LOADER,
            Programs.STAKE,
            Programs.VOTE,
            JupiterSwap.PROGRAM,
            JupiterSwap.EVENT_AUTHORITY,
            PercolatorDecoder.PROGRAM,
            PhoenixDecoder.ETERNAL_PROGRAM,
            PhoenixDecoder.EMBER_PROGRAM,
            PhoenixDecoder.EMBER_STATE,
            SquadsAccounts.PROGRAM_ID,
        ) + Programs.MEMOS

        val candidateAddresses = instructions
            .flatMap { ix ->
                when (ix.programId.value) {
                    in tokenProgramSet, Programs.ATA -> ix.keys
                    JupiterSwap.PROGRAM -> ix.keys.take(13)
                    else -> emptyList()
                }.map { k -> k.pubkey.value }
            }
            .filter { it !in ignoredPrograms }
            .distinct()
        if (candidateAddresses.isEmpty()) return DecodeContext()

        val firstRead = readVerifiedChunks(candidateAddresses, minContextSlot = minContextSlot, expectedEndpoints = expectedEndpoints)
        receiptOut.addAll(firstRead.read.accounts)

        val assets = mutableMapOf<String, AssetRef>()
        val tokenAccounts = mutableMapOf<String, Pair<String, String>>() // account -> (mint, ownerProgram)

        fun parseMint(address: String, data: ByteArray) {
            if (data.size < 82 || (data[45].toInt() and 0xff) != 1) {
                throw ChainDataException("INVALID_TOKEN_METADATA", "Invalid SPL mint account $address.")
            }
            val decimals = (data[44].toInt() and 0xff).toLong()
            assets[address] = AssetRef(mint = AssetMint(address), decimals = decimals)
        }

        for (info in firstRead.accounts) {
            if (info == null || info.owner.value !in tokenProgramSet) continue
            val data = decodeBase64Exact(info.dataB64)
            val isMint = data.size == 82 || (data.size > 165 && (data[165].toInt() and 0xff) == 1)
            if (isMint) {
                parseMint(info.address.value, data)
            } else if (data.size >= 165 && (data[108].toInt() and 0xff) in 1..2) {
                val mintAddress = Base58.encode(data.copyOfRange(0, 32))
                tokenAccounts[info.address.value] = mintAddress to info.owner.value
            }
        }

        val missingMints = tokenAccounts.values.map { it.first }.distinct().filter { it !in assets }
        if (missingMints.isNotEmpty()) {
            val mintRead = readVerifiedChunks(missingMints, minContextSlot = minContextSlot, expectedEndpoints = expectedEndpoints)
            receiptOut.addAll(mintRead.read.accounts)
            for (i in missingMints.indices) {
                val mintAddr = missingMints[i]
                val mintInfo = mintRead.accounts[i]
                    ?: throw ChainDataException("INVALID_TOKEN_METADATA", "Missing SPL mint account $mintAddr.")
                val mismatchedProgram = tokenAccounts.values.any { (m, ownerProg) -> m == mintAddr && ownerProg != mintInfo.owner.value }
                if (mismatchedProgram) {
                    throw ChainDataException("INVALID_TOKEN_METADATA", "Token account program does not match mint owner for $mintAddr.")
                }
                parseMint(mintInfo.address.value, decodeBase64Exact(mintInfo.dataB64))
            }
        }

        return DecodeContext(
            assets = assets,
            tokenAccounts = tokenAccounts.mapValues { (_, pair) -> assets.getValue(pair.first) },
        )
    }

    private fun readVerifiedChunks(
        addresses: List<String>,
        minContextSlot: Long? = null,
        expectedEndpoints: List<String>? = null,
    ): ReadVerifiedResult {
        if (addresses.isEmpty()) {
            throw IllegalArgumentException("Verified read requires at least one address")
        }
        val accounts = mutableListOf<AccountInfo?>()
        val receipts = mutableListOf<VerifiedReadAccountsItem>()
        var endpoints: List<String>? = expectedEndpoints
        for (chunk in addresses.chunked(maxVerifiedAccountsPerBatch)) {
            val part = readVerifiedBatch(chunk, minContextSlot)
            val currentEndpoints = part.read.endpoints
            if (endpoints != null && endpoints != currentEndpoints) {
                throw EndpointMismatchStop(
                    VerifiedRead(
                        accounts = part.read.accounts,
                        endpoints = currentEndpoints,
                        match = false,
                    ),
                )
            }
            endpoints = currentEndpoints
            accounts.addAll(part.accounts)
            receipts.addAll(part.read.accounts)
        }
        return ReadVerifiedResult(
            accounts = accounts,
            read = VerifiedRead(accounts = receipts, endpoints = endpoints!!, match = true),
        )
    }

    private fun readVerifiedBatch(addresses: List<String>, minContextSlot: Long? = null): ReadVerifiedResult {
        val raw: JsonObject = try {
            rpc.readVerified(addresses, commitment = commitment, minContextSlot = minContextSlot)
        } catch (mismatch: VerificationMismatchException) {
            throw EndpointMismatchStop(decodeMismatchRead(mismatch.read))
        }
        val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        if (!result.read.match) {
            throw EndpointMismatchStop(result.read)
        }
        if (result.read.endpoints.size != 2 || result.accounts.size != addresses.size || result.read.accounts.size != addresses.size) {
            throw ChainDataException("RPC_PROTOCOL", "Verified read response shape does not match request.")
        }
        for (i in addresses.indices) {
            val expectedAddr = addresses[i]
            val receipt = result.read.accounts[i]
            val info = result.accounts[i]
            if (receipt.address.value != expectedAddr) {
                throw ChainDataException("RPC_PROTOCOL", "Verified read receipt address mismatch.")
            }
            if (minContextSlot != null && receipt.slot < minContextSlot) {
                throw ChainDataException("STALE_CONTEXT", "Verified read slot precedes minContextSlot.")
            }
            if (info != null) {
                if (info.address.value != expectedAddr || info.slot != receipt.slot) {
                    throw ChainDataException("RPC_PROTOCOL", "Verified account metadata disagrees with receipt.")
                }
                val hash = sha256Hex(decodeBase64Exact(info.dataB64))
                if (hash != receipt.dataHash) {
                    throw ChainDataException("RPC_PROTOCOL", "Verified account data hash disagrees with receipt.")
                }
            } else if (sha256Hex(byteArrayOf()) != receipt.dataHash) {
                throw ChainDataException("RPC_PROTOCOL", "Missing account hash disagrees with receipt.")
            }
        }
        return result
    }

    private fun decodeMismatchRead(raw: JsonObject): VerifiedRead {
        val read = ContractJson.decode<VerifiedRead>("VerifiedRead", raw.toString())
        return if (!read.match) read else read.copy(match = false)
    }

    private fun decodeValidatedMultisig(info: AccountInfo, expected: Address): MultisigAccount {
        if (info.executable || info.owner.value != SquadsAccounts.PROGRAM_ID || info.address != expected) {
            throw ChainDataException("INVALID_ACCOUNT", "Account ${expected.value} is not a Squads multisig.")
        }
        val account = SquadsAccounts.decode(info.owner.value, decodeBase64Exact(info.dataB64), "Multisig") as MultisigAccount
        if (SquadsLivePda.multisig(account.createKey) != expected.value) {
            throw ChainDataException("PDA_MISMATCH", "Multisig PDA does not match create key.")
        }
        val voters = account.members.count { (it.permissions.mask and 2) != 0 }
        if (account.threshold < 1 || account.threshold > voters) {
            throw ChainDataException("INVALID_ACCOUNT", "Multisig threshold is out of range.")
        }
        if (BigInteger(account.staleTransactionIndex) > BigInteger(account.transactionIndex)) {
            throw ChainDataException("INVALID_ACCOUNT", "Multisig staleTransactionIndex exceeds transactionIndex.")
        }
        if (account.members.any { it.permissions.mask !in 0..7 }) {
            throw ChainDataException("INVALID_ACCOUNT", "Invalid member permission mask.")
        }
        if (account.members.map { it.key }.distinct().size != account.members.size) {
            throw ChainDataException("INVALID_ACCOUNT", "Duplicate multisig members.")
        }
        return account
    }

    private fun decodeValidatedProposal(info: AccountInfo, multisig: Address, maxIndex: BigInteger): ProposalAccount {
        if (info.executable || info.owner.value != SquadsAccounts.PROGRAM_ID) {
            throw ChainDataException("INVALID_ACCOUNT", "Account ${info.address.value} is not a Squads proposal.")
        }
        val proposal = SquadsAccounts.decode(info.owner.value, decodeBase64Exact(info.dataB64), "Proposal") as ProposalAccount
        val idx = BigInteger(proposal.transactionIndex)
        if (proposal.multisig != multisig.value || idx < BigInteger.ONE || idx > maxIndex) {
            throw ChainDataException("PDA_MISMATCH", "Proposal multisig or transaction index is out of range.")
        }
        if (SquadsLivePda.proposal(multisig.value, proposal.transactionIndex) != info.address.value) {
            throw ChainDataException("PDA_MISMATCH", "Proposal account PDA does not match transaction index.")
        }
        return proposal
    }

    private fun decodeValidatedSpendingLimit(info: AccountInfo, multisig: Address): SpendingLimitView {
        if (info.executable || info.owner.value != SquadsAccounts.PROGRAM_ID) {
            throw ChainDataException("INVALID_ACCOUNT", "Spending limit ${info.address.value} has wrong owner.")
        }
        val limit = SquadsAccounts.decode(info.owner.value, decodeBase64Exact(info.dataB64), "SpendingLimit") as SpendingLimitAccount
        if (limit.multisig != multisig.value || SquadsLivePda.spendingLimit(multisig.value, limit.createKey) != info.address.value) {
            throw ChainDataException("PDA_MISMATCH", "Spending limit PDA or multisig mismatch.")
        }
        val period = when (limit.period) {
            0 -> SpendingLimitPeriod.V_oneTime
            1 -> SpendingLimitPeriod.V_day
            2 -> SpendingLimitPeriod.V_week
            3 -> SpendingLimitPeriod.V_month
            else -> throw ChainDataException("INVALID_ACCOUNT", "Invalid spending limit period.")
        }
        val mint = if (limit.mint == Programs.SYSTEM) AssetMint("SOL") else AssetMint(limit.mint)
        return SpendingLimitView(
            address = info.address,
            vaultIndex = limit.vaultIndex.toLong(),
            mint = mint,
            amount = U64(limit.amount),
            remaining = U64(limit.remainingAmount),
            period = period,
            members = limit.members.map(::Address),
            destinations = limit.destinations.map(::Address),
        )
    }

    private fun rosterMembers(
        account: MultisigAccount, agentKeys: Set<Address>, memberLabels: Map<Address, String>,
    ) = account.members.map { member ->
        val key = Address(member.key)
        Member(
            key = key,
            initiate = (member.permissions.mask and 1) != 0,
            vote = (member.permissions.mask and 2) != 0,
            execute = (member.permissions.mask and 4) != 0,
            label = memberLabels[key],
            kind = if (key in agentKeys) MemberKind.V_agent else MemberKind.V_human,
        )
    }

    private fun buildSnapshot(
        info: AccountInfo,
        account: MultisigAccount,
        spendingLimits: List<SpendingLimitView>,
        vaultIndexes: List<Int>,
        agentKeys: Set<Address>,
        memberLabels: Map<Address, String>,
    ): SquadronSnapshot {
        val allVaultIndexes = (listOf(0) + vaultIndexes + spendingLimits.map { it.vaultIndex.toInt() })
            .distinct()
            .sorted()
        return SquadronSnapshot(
            multisig = info.address,
            createKey = Address(account.createKey),
            configAuthority = account.configAuthority.takeUnless { it == Programs.SYSTEM }?.let(::Address),
            threshold = account.threshold.toLong(),
            timeLockSec = account.timeLock,
            transactionIndex = U64(account.transactionIndex),
            staleTransactionIndex = U64(account.staleTransactionIndex),
            rentCollector = account.rentCollector?.let(::Address),
            members = rosterMembers(account, agentKeys, memberLabels),
            vaults = allVaultIndexes.map { idx ->
                SquadronSnapshotVaultsItem(
                    index = idx.toLong(),
                    address = Address(SquadsLivePda.vault(info.address.value, idx)),
                )
            },
            spendingLimits = spendingLimits,
            slot = info.slot,
        )
    }

    private fun mapStatus(status: StoredProposalStatus): Pair<ProposalStatus, Long> {
        val (mapped, secondsText) = when (status) {
            is StoredProposalStatus.Draft -> ProposalStatus.V_draft to status.timestamp
            is StoredProposalStatus.Active -> ProposalStatus.V_active to status.timestamp
            is StoredProposalStatus.Approved -> ProposalStatus.V_approved to status.timestamp
            is StoredProposalStatus.Rejected -> ProposalStatus.V_rejected to status.timestamp
            is StoredProposalStatus.Executed -> ProposalStatus.V_executed to status.timestamp
            is StoredProposalStatus.Cancelled -> ProposalStatus.V_cancelled to status.timestamp
            StoredProposalStatus.Executing -> throw ChainDataException(
                "UNSUPPORTED_STATUS",
                "Deprecated Executing status has no contract representation.",
            )
        }
        val ms = BigInteger(secondsText).multiply(BigInteger.valueOf(1000L))
        if (ms < BigInteger.ZERO || ms > MAX_UNIX_MS) {
            throw ChainDataException("INVALID_ACCOUNT", "Proposal timestamp is outside UnixMs range.")
        }
        return mapped to ms.toLong()
    }

    private inline fun <T> executeChain(block: () -> RepositoryResult<T>): RepositoryResult<T> = try {
        block()
    } catch (stop: EndpointMismatchStop) {
        RepositoryResult.EndpointMismatch(stop.read)
    } catch (mismatch: VerificationMismatchException) {
        RepositoryResult.EndpointMismatch(decodeMismatchRead(mismatch.read))
    } catch (e: ChainDataException) {
        RepositoryResult.Failure(e.code, e.message ?: e.code)
    } catch (e: AccountDecodeException) {
        RepositoryResult.Failure("DECODE_ERROR", e.message ?: "Account could not be decoded.")
    } catch (e: RpcResponseException) {
        RepositoryResult.Failure("RPC_ERROR", "RPC returned error ${e.code}.")
    } catch (e: RpcProtocolException) {
        RepositoryResult.Failure("RPC_PROTOCOL", e.message ?: "Invalid RPC response.")
    } catch (e: RpcTransportException) {
        RepositoryResult.Failure("RPC_TRANSPORT", e.message ?: "RPC transport failed.")
    } catch (_: java.io.IOException) {
        if (Thread.currentThread().isInterrupted) throw CancellationException("RPC read cancelled")
        RepositoryResult.Unavailable("rpc")
    } catch (e: SerializationException) {
        RepositoryResult.Failure("INVALID_RESPONSE", e.message ?: "Invalid RPC JSON payload.")
    } catch (e: IllegalArgumentException) {
        RepositoryResult.Failure("INVALID_DATA", e.message ?: "Invalid chain data.")
    }

    private fun parsePositiveU64(index: U64): BigInteger? {
        val n = BigInteger(index.value)
        return if (n < BigInteger.ONE || n > MAX_U64) null else n
    }

    private fun isInitiateOnly(mask: Int): Boolean =
        (mask and 1) != 0 && (mask and 2) == 0 && (mask and 4) == 0

    private fun decodeBase64Exact(text: String): ByteArray {
        val bytes = Base64.getDecoder().decode(text)
        if (Base64.getEncoder().encodeToString(bytes) != text) {
            throw ChainDataException("RPC_PROTOCOL", "Noncanonical base64 account data.")
        }
        return bytes
    }

    private fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(bytes)
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private class EndpointMismatchStop(val read: VerifiedRead) : RuntimeException("RPC endpoints disagree")
    private class ChainDataException(val code: String, message: String) : RuntimeException(message)

    companion object {
        private val MAX_U64 = BigInteger("18446744073709551615")
        private val MAX_UNIX_MS = BigInteger.valueOf(9_007_199_254_740_991L)
    }
}
