package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.LoadedAddress
import com.opensquadron.app.feature.send.TransferLookups
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.swap.ImportedSwap
import com.opensquadron.app.feature.swap.swapTable
import com.opensquadron.app.feature.swap.SwapBalances
import com.opensquadron.app.feature.swap.SwapScope
import java.util.concurrent.CancellationException
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.TransactionInstruction

/** Canonical legacy/v0 packet for a single unsigned vault. Preserve all site bytes for identity,
 * including the original blockhash. Only the native proposal uses a fresh verified blockhash. */
internal class BrowserPacket private constructor(
    private val request: ByteArray,
    private val vault: Address,
    private val instructions: List<TransactionInstruction>,
    private val tables: List<AddressLookupTable>,
    val transferLookups: TransferLookups?,
) {
    val bytes get() = request.copyOf()
    val isSwap = instructions.any { it.programId == JupiterSwap.PROGRAM }

    fun transfer(selected: Address): List<TransactionInstruction> {
        enforce(selected == vault, BrowserIssue.Vault)
        enforce(!isSwap && (tables.isEmpty() || transferLookups != null) && instructions.size <= 8 &&
            instructions.all { it.accounts.size in 2..6 }, BrowserIssue.Unsupported)
        return instructions
    }

    fun swap(scope: SwapScope, balances: SwapBalances): ImportedSwap {
        enforce(isSwap && vault.value == scope.vault, BrowserIssue.Vault)
        return try {
            ImportedSwap.reconstruct(request, instructions, tables, scope, balances)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            throw BrowserRefusal(BrowserIssue.Swap)
        }
    }

    private class Cursor(private val bytes: ByteArray) {
        private var offset = 0
        fun next(): Int {
            enforce(offset < bytes.size)
            return bytes[offset++].toInt() and 255
        }
        fun take(count: Int): ByteArray {
            enforce(count in 0..(bytes.size - offset))
            val start = offset
            offset += count
            return bytes.copyOfRange(start, offset)
        }
        fun length(): Int {
            var result = 0
            repeat(3) { i ->
                val value = next()
                enforce((i == 0 || value != 0) && (i != 2 || value <= 3))
                result = result or ((value and 127) shl (i * 7))
                if (value < 128) return result
            }
            throw BrowserRefusal(BrowserIssue.Wire)
        }
        fun indices(): List<Int> {
            val count = length()
            enforce(count <= 64, BrowserIssue.Unsupported)
            return List(count) { next() }
        }
        fun complete() = offset == bytes.size
    }

    private class Instruction(val program: Int, val keys: List<Int>, val data: ByteArray)
    private class Lookup(val table: String, val writable: List<Int>, val readonly: List<Int>)

    companion object {
        suspend fun read(
            raw: ByteArray,
            selected: Address,
            transferRpc: TransferRpc? = null,
            minSlot: Long = 0,
            resolve: suspend (List<String>) -> List<AddressLookupTable> = { throw BrowserRefusal(BrowserIssue.Lookup) },
        ): BrowserPacket {
            enforce(raw.size in 1..1232)
            val request = raw.copyOf()
            val cursor = Cursor(request)
            enforce(cursor.length() == 1, BrowserIssue.Unsupported)
            enforce(cursor.take(64).all { it == 0.toByte() }, BrowserIssue.Signed)
            val header = cursor.next()
            val versioned = header >= 128
            enforce(!versioned || header == 128, BrowserIssue.Unsupported)
            val signers = if (versioned) cursor.next() else header
            enforce(signers == 1 && cursor.next() == 0, BrowserIssue.Vault)
            val readonly = cursor.next()
            val count = cursor.length()
            enforce(count in 2..64 && readonly in 1 until count)
            val keys = MutableList(count) { i ->
                AccountMeta(Base58.encode(cursor.take(32)), isSigner = i == 0, isWritable = i < count - readonly)
            }
            enforce(keys.first().pubkey == selected.value, BrowserIssue.Vault)
            cursor.take(32)
            val n = cursor.length()
            enforce(n in 1..8, BrowserIssue.Unsupported)
            val records = List(n) {
                val program = cursor.next()
                enforce(program in keys.indices && !keys[program].isWritable && !keys[program].isSigner)
                Instruction(program, cursor.indices(), cursor.take(cursor.length()))
            }
            val isSwap = records.any { keys[it.program].pubkey == JupiterSwap.PROGRAM }
            val tableCount = if (versioned) cursor.length() else 0
            enforce(tableCount <= 4 && (isSwap || tableCount == 0 || transferRpc != null), BrowserIssue.Lookup)
            val lookups = List(tableCount) {
                val entry = Lookup(Base58.encode(cursor.take(32)), cursor.indices(), cursor.indices())
                val indices = entry.writable + entry.readonly
                enforce(indices.size in 1..64 && indices.distinct().size == indices.size, BrowserIssue.Lookup)
                entry
            }
            val ids = lookups.map { it.table }
            enforce(cursor.complete())
            val total = count + lookups.sumOf { it.writable.size + it.readonly.size }
            val touched = records.flatMap { it.keys + it.program }.toSet()
            enforce(total <= 64 && touched == (0 until total).toSet())
            enforce(ids.distinct().size == ids.size && keys.none { it.pubkey in ids }, BrowserIssue.Lookup)
            // The swap callback alone cannot authorize a transfer. Send needs the complete
            // paired rows, including metadata, for release-time comparison.
            val paired: Accounts? = if (!isSwap && ids.isNotEmpty()) {
                try {
                    val rpc = requireNotNull(transferRpc)
                    rpc.mainnet()
                    rpc.verified(ids, minSlot).also { enforce(it.slot >= minSlot, BrowserIssue.Lookup) }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    throw BrowserRefusal(BrowserIssue.Lookup)
                }
            } else null
            val loaded = mutableListOf<LoadedAddress>()
            val tables = when {
                ids.isEmpty() -> emptyList()
                paired != null -> try {
                    ids.map { paired.swapTable(it) }
                } catch (_: Exception) {
                    throw BrowserRefusal(BrowserIssue.Lookup)
                }
                else -> resolve(ids)
            }
            enforce(tables.map { it.key } == ids, BrowserIssue.Lookup)
            // Solana loads all writable addresses across all tables before any read-only ones.
            for (writable in listOf(true, false)) {
                for ((i, lookup) in lookups.withIndex()) {
                    for (index in if (writable) lookup.writable else lookup.readonly) {
                        val key = tables[i].addresses.getOrNull(index) ?: throw BrowserRefusal(BrowserIssue.Lookup)
                        enforce(key !in ids, BrowserIssue.Lookup)
                        if (paired != null) loaded += LoadedAddress(keys.size, lookup.table, index, key, writable)
                        keys += AccountMeta(key, isWritable = writable)
                    }
                }
            }
            enforce(keys.distinctBy { it.pubkey }.size == keys.size)
            val instructions = records.map { ix ->
                TransactionInstruction(keys[ix.program].pubkey, ix.keys.map { keys[it] }, ix.data)
            }
            val proof = paired?.let {
                try {
                    TransferLookups(request, ids, it, loaded)
                } catch (_: Exception) {
                    throw BrowserRefusal(BrowserIssue.Lookup)
                }
            }
            return BrowserPacket(request, selected, instructions, tables, proof)
        }
    }
}
