package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.STOP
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
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SpendingLimitAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredMember
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.wire.SquadsPda

internal const val NO_LIMITS_READ = "Both providers must verify the full list of spending limits for this change."
internal const val AUTHORITY = "A configuration authority controls this squadron. Member proposals can’t change its settings."
internal const val NOT_PROPOSER = "This wallet doesn’t have permission to propose changes."
internal const val PROPOSAL_WINDOW = 32

internal val StoredMember.canInitiate get() = permissions.mask and 1 != 0
internal val StoredMember.canVote get() = permissions.mask and 2 != 0
internal val StoredMember.canExecute get() = permissions.mask and 4 != 0
internal val MultisigAccount.voters get() = members.count { it.canVote }
internal val MultisigAccount.executors get() = members.count { it.canExecute }
internal val MultisigAccount.controlled get() = configAuthority != SquadsPda.SYSTEM_PROGRAM
internal fun MultisigAccount.canPropose(member: Address?) =
    !controlled && members.any { it.key == member?.value && it.canInitiate }

internal data class VerifiedLimit(val address: String, val data: SpendingLimitAccount)
internal data class LimitSet(val entries: List<VerifiedLimit>, val slot: Long)
internal data class RecentProposal(
    val index: String,
    val record: ProposalAccount,
    val stale: Boolean,
    val isConfig: Boolean,
    val nonce: Boolean?,
) {
    val awaitingExecution get() = record.status is StoredProposalStatus.Approved && !(stale && isConfig)
    val voting get() = record.status is StoredProposalStatus.Active && !stale
}

internal data class GovernanceSnapshot(
    val address: Address,
    val roster: MultisigAccount,
    val slot: Long,
    val limits: LimitSet?,
    val recent: List<RecentProposal>?,
) {
    val nextIndex: String? get() = (roster.transactionIndex.toBigInteger() + BigInteger.ONE)
        .takeIf { it.bitLength() <= 64 }?.toString()
    val partialHistory get() = roster.transactionIndex.toBigInteger() > PROPOSAL_WINDOW.toBigInteger()
    val vaultZero get() = SquadsPda.vault(address.value, 0).pubkey
}

internal fun verifiedRoster(info: AccountInfo?, address: String): MultisigAccount {
    val roster = multisigAccount(info, address)
    val expected = GovernancePda.multisig(roster.createKey)
    ensureTransfer(roster.bump == expected.bump && address == expected.pubkey, STOP)
    return roster
}

internal fun decodeLimit(info: AccountInfo, squadron: String): VerifiedLimit {
    ensureTransfer(!info.executable, STOP)
    val limit = SquadsAccounts.decode(info.owner.value, info.bytes(), "SpendingLimit") as SpendingLimitAccount
    val expected = GovernancePda.spendingLimit(squadron, limit.createKey)
    ensureTransfer(limit.multisig == squadron && limit.bump == expected.bump && info.address.value == expected.pubkey &&
        limit.members.distinct().size == limit.members.size && limit.destinations.distinct().size == limit.destinations.size &&
        limit.remainingAmount.toBigInteger() <= limit.amount.toBigInteger(), STOP)
    return VerifiedLimit(info.address.value, limit)
}

internal interface GovernanceRpc : TransferRpc {
    suspend fun limits(squadron: String, minSlot: Long): LimitSet
}

/** Verified program enumeration plus point reads of every result. A disabled index is never an empty list. */
internal class DeviceGovernanceRpc(
    endpoints: EndpointPair, transport: RpcTransport = HttpRpcTransport(),
) : GovernanceRpc, TransferRpc by DualTransferRpc(endpoints, transport) {
    private val reader = SolanaRpc(endpoints.primary, endpoints.secondary, transport)

    override suspend fun limits(squadron: String, minSlot: Long): LimitSet {
        val tag = MessageDigest.getInstance("SHA-256").digest("account:SpendingLimit".toByteArray()).copyOf(8)
        val filters = JsonArray(listOf(buildJsonObject {
            put("memcmp", buildJsonObject {
                put("offset", 0)
                put("bytesB58", Base58.encode(tag + Base58.address(squadron)))
            })
        }))
        val result = runInterruptible(Dispatchers.IO) {
            val raw = reader.readVerifiedProgramAccounts(SquadsAccounts.PROGRAM_ID, filters, minContextSlot = minSlot)
            ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        }
        val proof = result.read
        ensureTransfer(proof.match && proof.endpoints == listOf(pair.primary, pair.secondary) &&
            proof.accounts.size == result.accounts.size && result.accounts.size <= 512, STOP)
        val rows = result.accounts.mapIndexed { i, row ->
            val receipt = proof.accounts[i]
            ensureTransfer(row != null && receipt.address == row.address && receipt.slot == row.slot &&
                row.slot >= minSlot && !row.executable, STOP)
            row!!
        }
        ensureTransfer(rows.distinctBy { it.address }.size == rows.size, STOP)
        var slot = rows.maxOfOrNull { it.slot } ?: minSlot
        for (chunk in rows.chunked(100)) {
            val byKey = chunk.associateBy { it.address.value }
            val point = verified(byKey.keys.toList(), slot)
            ensureTransfer(point.sameState(Accounts(slot, byKey)), CHANGED)
            slot = point.slot
        }
        return LimitSet(rows.map { decodeLimit(it, squadron) }.sortedBy { it.address }, slot)
    }
}

private suspend fun <T> optionalInventory(block: suspend () -> T): T? = try {
    block()
} catch (cancelled: CancellationException) {
    throw cancelled
} catch (mismatch: VerificationMismatchException) {
    throw mismatch
} catch (changed: SendStop) {
    if (changed.detail == STOP || changed.detail == CHANGED) throw changed
    null
} catch (_: Exception) {
    null
}

internal suspend fun GovernanceRpc.snapshot(address: Address): GovernanceSnapshot = coroutineScope {
    mainnet()
    val id = address.value
    val first = verified(listOf(id), 0)
    val roster = verifiedRoster(first[id], id)
    val spending = async { optionalInventory { limits(id, first.slot) } }
    val last = async { optionalInventory { recentProposals(id, roster, first.slot) } }
    val limits = spending.await()
    val recent = last.await()
    val latest = verified(listOf(id), maxOf(first.slot, limits?.slot ?: 0L))
    ensureTransfer(first.sameState(latest), CHANGED)
    GovernanceSnapshot(address, roster, latest.slot, limits, recent)
}

private suspend fun TransferRpc.recentProposals(
    multisig: String, roster: MultisigAccount, slot: Long,
): List<RecentProposal> {
    val n = roster.transactionIndex.toBigInteger()
    val indices = (0 until PROPOSAL_WINDOW).map { n - it.toBigInteger() }.filter { it > BigInteger.ZERO }
    if (indices.isEmpty()) return emptyList()
    val keys = indices.flatMap { listOf(SquadsPda.proposal(multisig, it.toString()).pubkey,
        SquadsPda.transaction(multisig, it.toString()).pubkey) }
    val read = verified(keys, slot)
    return indices.mapIndexedNotNull { i, index ->
        val proposal = read[keys[2 * i]] ?: return@mapIndexedNotNull null
        val p = SquadsAccounts.decode(proposal.owner.value, proposal.bytes(), "Proposal") as ProposalAccount
        ensureTransfer(!proposal.executable && p.multisig == multisig && p.transactionIndex == index.toString() &&
            p.bump == SquadsPda.proposal(multisig, index.toString()).bump, STOP)
        val account = read[keys[2 * i + 1]]
        val stored = account?.let {
            ensureTransfer(!it.executable, STOP)
            SquadsAccounts.decode(it.owner.value, it.bytes())
        }
        val nonce = when (stored) {
            is VaultTransactionAccount -> {
                ensureTransfer(stored.multisig == multisig && stored.index == index.toString() &&
                    stored.bump == SquadsPda.transaction(multisig, stored.index).bump, STOP)
                val message = stored.message
                val detected = message.instructions.any { ix ->
                    message.accountKeys.getOrNull(ix.programIdIndex) == SquadsPda.SYSTEM_PROGRAM &&
                        ix.data.size >= 4 && ix.data[0] in 4..7 && ix.data.subList(1, 4) == listOf(0, 0, 0)
                }
                if (!detected && message.addressTableLookups.isNotEmpty()) null else detected
            }
            is ConfigTransactionAccount -> {
                ensureTransfer(stored.multisig == multisig && stored.index == index.toString() &&
                    stored.bump == SquadsPda.transaction(multisig, stored.index).bump, STOP)
                false
            }
            else -> null
        }
        RecentProposal(index.toString(), p, index <= roster.staleTransactionIndex.toBigInteger(),
            stored is ConfigTransactionAccount, nonce)
    }
}
