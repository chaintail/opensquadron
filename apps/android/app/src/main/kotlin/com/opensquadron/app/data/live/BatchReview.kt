package com.opensquadron.app.data.live

import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.accounts.BatchAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.VaultBatchTransactionAccount
import opensquadron.chaincore.decode.core.DecodeResult
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.SquadsPda

internal const val BATCH_WINDOW = 5
internal const val MAX_BATCH_ITEM = 0xffff_ffffL

/** All three parent accounts are part of the identity, including the current voters and votes. */
internal data class BatchBinding(
    val proposal: ProposalView,
    val members: Set<Address>,
    val voters: List<Address>,
    val executors: List<Address>,
    val timeLockSec: Long,
)

internal enum class BatchProblem {
    Network, Disagreement, Changed, InvalidProgress, Outside, MissingItem, InvalidItem, Lookup, TooLarge, Unavailable,
}

/** Display only. A child has no proposal address or independent signing intent. */
internal data class BatchItem(
    val ordinal: Long,
    val address: Address,
    val instructions: List<Ix>,
    val actions: List<DecodedAction>,
    val flags: List<RiskFlag>,
    val tableAddresses: List<Address>,
)

internal sealed interface BatchRead {
    data class Problem(val reason: BatchProblem, val ordinal: Long? = null) : BatchRead
    data class Page(
        val binding: BatchBinding,
        val first: Long,
        val size: Long,
        val executed: Long,
        val items: List<BatchItem>,
        val read: VerifiedRead,
    ) : BatchRead {
        val nextInOrder: Long? get() {
            val parent = binding.proposal
            if (executed >= size || parent.status != ProposalStatus.V_approved) return null
            return executed + 1
        }
    }
}

internal class BatchReadFailure(val problem: BatchRead.Problem) : RuntimeException()
private fun stop(reason: BatchProblem, ordinal: Long? = null): Nothing =
    throw BatchReadFailure(BatchRead.Problem(reason, ordinal))

internal fun BatchAccount.consistentWith(status: ProposalStatus): Boolean {
    if (size !in 0L..MAX_BATCH_ITEM || executedTransactionIndex !in 0L..size) return false
    return when (status) {
        ProposalStatus.V_executed -> executedTransactionIndex == size
        ProposalStatus.V_approved, ProposalStatus.V_cancelled -> size == 0L || executedTransactionIndex < size
        else -> executedTransactionIndex == 0L
    }
}

/**
 * Read five consecutive ordinal positions, with their voting context in every group.
 * Each table read includes every sibling. No partial list escapes on a missing child,
 * a changed hash or a missing table. Table metadata is checked against a floor both
 * hosts had to meet, never the primary RPC's reported slot alone.
 */
internal class BatchPageReader(
    private val binding: BatchBinding,
    private val read: (List<String>, Long) -> ReadVerifiedResult,
    private val verifyParent: (ReadVerifiedResult) -> BatchAccount,
    private val decode: (List<List<Ix>>, String, Long, MutableList<VerifiedReadAccountsItem>) -> List<DecodeResult>,
) {
    private data class Child(val ordinal: Long, val address: Address, val data: VaultBatchTransactionAccount)
    private val view = binding.proposal
    private val parent = listOf(view.multisig, view.pdas.proposal, view.pdas.transaction).map { it.value }
    private val receipts = linkedMapOf<String, VerifiedReadAccountsItem>()
    private val owners = mutableMapOf<String, Pair<Address, Boolean>>()
    private var floor = 0L

    fun load(first: Long): BatchRead.Page {
        if (first !in 1L..MAX_BATCH_ITEM || (first - 1) % BATCH_WINDOW != 0L) stop(BatchProblem.Outside)
        val squadron = view.multisig.value
        val index = view.index.value
        if (view.kind != ProposalViewKind.V_batch || index.toULong() == 0uL ||
            SquadsPda.proposal(squadron, index).pubkey != parent[1] ||
            SquadsPda.transaction(squadron, index).pubkey != parent[2] ||
            !view.read.match || view.read.endpoints.distinct().size != 2 || view.read.endpoints.size != 2 ||
            view.read.accounts.size != 3 || view.read.accounts.map { it.address.value }.toSet() != parent.toSet()
        ) stop(BatchProblem.Changed)
        pin(view.read)
        val count = minOf(BATCH_WINDOW.toLong(), MAX_BATCH_ITEM - first + 1).toInt()
        val addresses = List(count) { SquadsPda.batchTransaction(squadron, index, first + it) }
        val group = checked(parent + addresses.map { it.pubkey })
        val batch = verifyParent(group)
        if (!batch.consistentWith(view.status)) stop(BatchProblem.InvalidProgress)
        if (first > maxOf(batch.size, 1L)) stop(BatchProblem.Outside)

        val children = addresses.mapIndexedNotNull { offset, derived ->
            val ordinal = first + offset
            val info = group.accounts[3 + offset]
            if (ordinal > batch.size) {
                if (info != null) stop(BatchProblem.Changed)
                return@mapIndexedNotNull null
            }
            if (info == null) stop(BatchProblem.MissingItem, ordinal)
            if (info.executable || info.address.value != derived.pubkey) stop(BatchProblem.InvalidItem, ordinal)
            val row = childData(info, ordinal)
            if (row.bump != derived.bump || row.ephemeralSignerBumps.size > 255 ||
                row.ephemeralSignerBumps.withIndex().any { (i, b) -> SquadsPda.ephemeral(parent[2], i).bump != b }
            ) stop(BatchProblem.InvalidItem, ordinal)
            Child(ordinal, info.address, row)
        }
        val stable = parent + children.map { it.address.value }
        receipts.keys.retainAll(stable.toSet())
        val tables = resolveTables(children, stable)
        val instructions = children.map { child ->
            try {
                StoredMessages.decompile(child.data.message, tables)
            } catch (_: IllegalArgumentException) {
                stop(BatchProblem.InvalidItem, child.ordinal)
            }
        }
        val metadata = mutableListOf<VerifiedReadAccountsItem>()
        val vault = SquadsPda.vault(squadron, batch.vaultIndex).pubkey
        val outcomes = if (instructions.isEmpty()) emptyList() else decode(instructions, vault, floor, metadata)
        if (metadata.isNotEmpty()) {
            pin(view.read.copy(accounts = metadata))
            // Decoding token mints or portfolio owners may have crossed a mutable boundary.
            if (tables.isEmpty()) checked(stable)
        }
        if (tables.isNotEmpty() && (metadata.isNotEmpty() || tables.size > 10 - stable.size)) {
            for (keys in tables.map { it.key }.chunked(10 - stable.size)) checked(stable + keys)
        }
        if (outcomes.size != children.size) stop(BatchProblem.Changed)
        val items = children.mapIndexed { i, child ->
            BatchItem(child.ordinal, child.address, instructions[i], outcomes[i].actions, outcomes[i].flags,
                child.data.message.addressTableLookups.map { Address(it.accountKey) })
        }
        return BatchRead.Page(binding, first, batch.size, batch.executedTransactionIndex, items,
            view.read.copy(accounts = receipts.values.toList()))
    }

    private fun childData(info: AccountInfo, ordinal: Long): VaultBatchTransactionAccount {
        // Bound work before decoding on-chain variable-length arrays. Never truncate a message.
        if (info.dataB64.length > 90_000) stop(BatchProblem.TooLarge, ordinal)
        val child = try {
            SquadsAccounts.decode(info.owner.value, Base64.getDecoder().decode(info.dataB64),
                "VaultBatchTransaction") as VaultBatchTransactionAccount
        } catch (_: IllegalArgumentException) {
            stop(BatchProblem.InvalidItem, ordinal)
        }
        if (child.message.instructions.size > 128 ||
            child.message.instructions.sumOf { it.accountIndexes.size } > 1024
        ) stop(BatchProblem.TooLarge, ordinal)
        return child
    }

    private fun resolveTables(children: List<Child>, stable: List<String>): List<AddressLookupTable> {
        val refs = children.flatMap { it.data.message.addressTableLookups }.groupBy { it.accountKey }
        if (refs.isEmpty()) return emptyList()
        if (refs.size > 16) stop(BatchProblem.TooLarge)
        if (refs.keys.any { it in stable }) stop(BatchProblem.Lookup)
        val result = mutableListOf<AddressLookupTable>()
        for (chunk in refs.keys.chunked(10 - stable.size)) {
            val initialFloor = floor
            val keys = stable + chunk
            val accounts = checked(keys)
            var needed = initialFloor
            for ((offset, key) in chunk.withIndex()) {
                val ordinal = children.first { c -> c.data.message.addressTableLookups.any { it.accountKey == key } }.ordinal
                val info = accounts.accounts[stable.size + offset] ?: stop(BatchProblem.Lookup, ordinal)
                val table = try {
                    val raw = LookupTables.decode(ContractJson.encodeToElement(info).jsonObject)
                    ContractJson.decode<LookupTable>("LookupTable", raw.toString())
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    stop(BatchProblem.Lookup, ordinal)
                }
                if (table.address.value != key || table.deactivationSlot.value != "18446744073709551615" ||
                    table.lastExtendedSlot > info.slot
                ) stop(BatchProblem.Lookup, ordinal)
                for (child in children) {
                    for (ref in child.data.message.addressTableLookups.filter { it.accountKey == key }) {
                        val indices = ref.writableIndexes + ref.readonlyIndexes
                        if (indices.isEmpty() || indices.any { it !in table.addresses.indices }) {
                            stop(BatchProblem.Lookup, child.ordinal)
                        }
                        if (indices.any { it >= table.lastExtendedSlotStartIndex }) {
                            needed = maxOf(needed, table.lastExtendedSlot + 1)
                        }
                    }
                }
                result += AddressLookupTable(key, table.addresses.map { it.value })
            }
            if (needed > initialFloor) {
                if (needed > 9_007_199_254_740_991L) stop(BatchProblem.Lookup)
                floor = maxOf(floor, needed)
                checked(keys)
            }
        }
        return result
    }

    private fun checked(keys: List<String>): ReadVerifiedResult {
        if (Thread.currentThread().isInterrupted) throw CancellationException("Batch review stopped")
        if (keys.size > 10 || keys.distinct().size != keys.size) stop(BatchProblem.Changed)
        val verified = read(keys, floor)
        if (verified.read.accounts.map { it.address.value } != keys || verified.accounts.size != keys.size)
            stop(BatchProblem.Changed)
        for ((i, key) in keys.withIndex()) {
            val row = verified.accounts[i]
            if (key in receipts && row == null) stop(BatchProblem.Changed)
            if (row != null) {
                val owner = row.owner to row.executable
                val previous = owners.put(key, owner)
                if (row.address.value != key || (previous != null && previous != owner) ||
                    (key in parent && (row.executable || row.owner.value != SquadsAccounts.PROGRAM_ID))
                ) stop(BatchProblem.Changed)
            }
        }
        pin(verified.read)
        return verified
    }

    private fun pin(read: VerifiedRead) {
        if (!read.match || read.endpoints != view.read.endpoints) stop(BatchProblem.Disagreement)
        var latest = floor
        for (proof in read.accounts) {
            val prev = receipts[proof.address.value]
            if (proof.slot <= 0L || proof.slot < floor || proof.slot > 9_007_199_254_740_991L ||
                !proof.dataHash.matches(HASH) || (prev != null && prev.dataHash != proof.dataHash)
            ) stop(BatchProblem.Changed)
            receipts[proof.address.value] = proof
            latest = maxOf(latest, proof.slot)
        }
        floor = latest
    }

    private companion object {
        val HASH = Regex("[0-9a-f]{64}")
    }
}
