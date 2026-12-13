package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.checkMint
import com.opensquadron.app.feature.send.checkedToken
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.USDC
import com.opensquadron.app.feature.swap.nativeAccount
import java.math.BigInteger
import java.security.MessageDigest
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import opensquadron.chaincore.accounts.BatchAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.wire.SquadsPda

/** Read the custody pins first to discover the feeds. The second contiguous bank snapshot
 * includes all custody and position accounts again, so a feed can never cross a market. */
internal suspend fun TransferRpc.jupiterSnapshot(
    scope: SwapScope, minSlot: Long, clock: () -> Long, extra: List<String> = emptyList(),
): JupiterSnapshot {
    mainnet()
    val markets = JupMarket.entries
    val contracts = markets.filterNot { it.stable }.flatMap { m ->
        listOf(JupContract(scope.vault, m, Side.V_long, m),
            JupContract(scope.vault, m, Side.V_short, JupMarket.USD_COIN),
            JupContract(scope.vault, m, Side.V_short, JupMarket.USDT))
    }
    val first = verified(markets.map { it.custody }, minSlot)
    val feeds = markets.associateWith { custodyState(it, first[it.custody]).oracle }
    ensureTransfer(feeds.values.distinct().size == markets.size, JUP_IDENTITY)
    val token = JupMarket.USD_COIN.token()
    val associated = token.associatedAddress(scope.vault)
    val keys = buildSet {
        add(scope.multisig.value)
        add(scope.vault)
        scope.member?.let { add(it.value) }
        add(USDC)
        add(associated)
        add(JUP_POOL)
        add(JupiterRequests.PROGRAM)
        markets.forEach { add(it.custody) }
        addAll(feeds.values)
        contracts.forEach { add(it.position) }
        addAll(extra)
    }
    val bank = verified(keys.toList(), first.slot)
    ensureTransfer(bank[JupiterRequests.PROGRAM]?.executable == true &&
        (bank[scope.vault] == null || bank[scope.vault].nativeAccount()), JUP_IDENTITY)
    val roster = multisigAccount(bank[scope.multisig.value], scope.multisig.value)
    val states = markets.associateWith { custodyState(it, bank[it.custody]).also { c ->
        ensureTransfer(c.oracle == feeds[it], JUP_CHANGED)
    } }
    val marks = states.mapValues { (_, c) -> venueMark(c, bank[c.oracle]) }
    val book = JupiterBook(states, marks, poolLifetime(bank[JUP_POOL]))
    val positions = contracts.mapNotNull { c -> bank[c.position]?.let { positionState(c, it) } }
        .filter { it.size > BigInteger.ZERO }
    checkMint(bank[USDC], token)
    val usdc = bank[associated]?.let { checkedToken(it, token, scope.vault) }
    return JupiterSnapshot(scope, roster, bank, book, positions, clock(), usdc).also {
        it.rows() // Validate arithmetic and coverage before exposing the snapshot to Compose.
    }
}

internal fun interface PositionIndex {
    suspend fun rows(program: String, prefix: ByteArray, offset: Int, address: String, minSlot: Long): List<AccountInfo>
}

internal class DevicePositionIndex(private val scope: SwapScope) : PositionIndex {
    override suspend fun rows(
        program: String, prefix: ByteArray, offset: Int, address: String, minSlot: Long,
    ): List<AccountInfo> = runInterruptible(Dispatchers.IO) {
        fun match(index: Int, bytes: String) = buildJsonObject {
            put("memcmp", buildJsonObject { put("offset", index); put("bytesB58", bytes) })
        }
        val endpoints = scope.endpoints
        val rpc = SolanaRpc(endpoints.primary, endpoints.secondary)
        val raw = rpc.readVerifiedProgramAccounts(program, JsonArray(listOf(
            match(0, Base58.encode(prefix)), match(offset, address),
        )), minContextSlot = minSlot)
        val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        val read = result.read
        ensureTransfer(read.match && read.endpoints == listOf(endpoints.primary, endpoints.secondary) &&
            read.accounts.size == result.accounts.size && read.accounts.size <= 4096, STOP)
        result.accounts.mapIndexed { i, row ->
            val evidence = read.accounts[i]
            ensureTransfer(row != null && row.slot == evidence.slot && row.address == evidence.address &&
                !row.executable && row.owner.value == program && row.slot >= minSlot, STOP)
            requireNotNull(row)
        }.also { rows -> ensureTransfer(rows.distinctBy { it.address }.size == rows.size, STOP) }
    }
}

private val proposalTag = MessageDigest.getInstance("SHA-256").digest("account:Proposal".toByteArray()).copyOf(8)

internal data class PositionConflict(val index: String? = null, val request: String? = null) {
    val detail = when {
        request != null -> "A Jupiter request still exists for this position. Check settlement or a refund before continuing."
        else -> "Proposal #$index may affect this position. Check it before creating another request."
    }
}

/** Check unclosed keeper requests separately from nonterminal proposals. Approved stale vault
 * transactions can still execute. A pending batch or unresolved lookup may also change the position. */
internal suspend fun PositionIndex.conflict(
    source: TransferRpc, snapshot: JupiterSnapshot, contract: JupContract,
): PositionConflict? = coroutineScope {
    val at = snapshot.pinned.slot
    val squad = snapshot.scope.multisig.value
    val requests = async { rows(JupiterRequests.PROGRAM, REQUEST_TAG, 104, contract.position, at) }
    val proposals = async { rows(SquadsAccounts.PROGRAM_ID, proposalTag, 8, squad, at) }
    val waiting = requests.await()
    if (waiting.isNotEmpty()) {
        val row = waiting.first()
        with(JupiterReader(row, row.address.value, REQUEST_TAG)) {
            require(key() == contract.vault && key() == JUP_POOL && key() == contract.market.custody &&
                key() == contract.position)
        }
        return@coroutineScope PositionConflict(request = row.address.value)
    }
    val live = proposals.await().mapNotNull { row ->
        val ballot = SquadsAccounts.decode(row.owner.value, row.bytes(), "Proposal") as ProposalAccount
        val index = ballot.transactionIndex
        val pda = SquadsPda.proposal(squad, index)
        ensureTransfer(ballot.multisig == squad && row.address.value == pda.pubkey && ballot.bump == pda.bump &&
            index.toBigInteger() <= snapshot.roster.transactionIndex.toBigInteger(), JUP_CHANGED)
        val active = when (ballot.status) {
            is StoredProposalStatus.Draft, is StoredProposalStatus.Active ->
                index.toBigInteger() > snapshot.roster.staleTransactionIndex.toBigInteger()
            is StoredProposalStatus.Approved, StoredProposalStatus.Executing -> true
            else -> false
        }
        if (active) index to SquadsPda.transaction(squad, index) else null
    }
    ensureTransfer(live.size <= 128, "Too many active proposals to check. Review the proposal queue first.")
    for (group in live.chunked(64)) {
        val records = source.verified(group.map { it.second.pubkey }, at)
        for ((index, pda) in group) {
            val row = records[pda.pubkey] ?: throw SendStop(JUP_CHANGED)
            ensureTransfer(!row.executable, JUP_CHANGED)
            val possible = when (val tx = SquadsAccounts.decode(row.owner.value, row.bytes())) {
                is BatchAccount -> tx.vaultIndex == snapshot.scope.vaultIndex
                is VaultTransactionAccount -> {
                    require(tx.multisig == squad && tx.index == index && tx.bump == pda.bump)
                    tx.vaultIndex == snapshot.scope.vaultIndex && (contract.position in tx.message.accountKeys ||
                        (JupiterRequests.PROGRAM in tx.message.accountKeys && tx.message.addressTableLookups.isNotEmpty()))
                }
                is opensquadron.chaincore.accounts.ConfigTransactionAccount -> false
                else -> throw SendStop(JUP_CHANGED)
            }
            if (possible) return@coroutineScope PositionConflict(index)
        }
    }
    null
}

internal suspend fun PositionIndex.findConflict(
    source: TransferRpc, snapshot: JupiterSnapshot, contract: JupContract,
): PositionConflict? = try {
    conflict(source, snapshot, contract)
} catch (e: CancellationException) {
    throw e
} catch (e: SendStop) {
    throw e
} catch (e: VerificationMismatchException) {
    throw SendStop(STOP)
} catch (_: Exception) {
    throw SendStop("Couldn’t check existing requests. Use two providers with program account reads enabled.")
}
