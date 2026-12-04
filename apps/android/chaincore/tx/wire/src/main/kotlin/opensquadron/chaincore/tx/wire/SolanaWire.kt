package opensquadron.chaincore.tx.wire

import java.io.ByteArrayOutputStream
import java.text.Collator
import java.util.Locale

/** Deterministic unsigned legacy and v0 messages, with zeroed signature slots for MWA. */
object SolanaWire {
    private data class Key(val address: String, var signer: Boolean = false, var writable: Boolean = false, var invoked: Boolean = false)
    private data class Lookup(val table: AddressLookupTable, val writable: List<Int>, val readonly: List<Int>)

    fun legacy(feePayer: String, blockhash: String, instructions: List<TransactionInstruction>): UnsignedTransaction =
        compile(feePayer, blockhash, instructions, null)

    fun v0(feePayer: String, blockhash: String, instructions: List<TransactionInstruction>,
           lookupTables: List<AddressLookupTable> = emptyList()): UnsignedTransaction =
        compile(feePayer, blockhash, instructions, lookupTables)

    private fun compile(payer: String, blockhash: String, instructions: List<TransactionInstruction>,
                        tables: List<AddressLookupTable>?): UnsignedTransaction {
        require(instructions.isNotEmpty()) { "At least one instruction is required" }
        Base58.publicKey(payer)
        val hash = Base58.publicKey(blockhash)
        val keys = linkedMapOf<String, Key>()
        fun insert(address: String): Key {
            Base58.publicKey(address)
            return keys.getOrPut(address) { Key(address) }
        }
        insert(payer).also { it.signer = true; it.writable = true }
        for (ix in instructions) {
            insert(ix.programId).invoked = true
            for (account in ix.accounts) insert(account.pubkey).also {
                it.signer = it.signer || account.isSigner
                it.writable = it.writable || account.isWritable
            }
        }
        require(keys.size <= 256) { "Transaction references more than 256 accounts" }
        require(tables == null || tables.map { it.key }.distinct().size == tables.size) { "Duplicate lookup tables" }
        val lookups = mutableListOf<Lookup>()
        val writableLoaded = mutableListOf<String>()
        val readonlyLoaded = mutableListOf<String>()
        for (table in tables.orEmpty()) {
            fun drain(writable: Boolean, loaded: MutableList<String>): List<Int> {
                val indexes = mutableListOf<Int>()
                val iterator = keys.iterator()
                while (iterator.hasNext()) {
                    val (address, key) = iterator.next()
                    if (key.signer || key.invoked || key.writable != writable) continue
                    val index = table.addresses.indexOf(address)
                    if (index >= 0) {
                        indexes.add(index)
                        loaded.add(address)
                        iterator.remove()
                    }
                }
                return indexes
            }
            val writable = drain(true, writableLoaded)
            val readonly = drain(false, readonlyLoaded)
            if (writable.isNotEmpty() || readonly.isNotEmpty()) lookups.add(Lookup(table, writable, readonly))
        }
        val collation = Collator.getInstance(Locale.US)
        fun rank(key: Key): Int = (if (key.signer) 0 else 2) + (if (key.writable) 0 else 1)
        val static = keys.values.sortedWith(Comparator { a, b ->
            when {
                a.address == payer -> if (b.address == payer) 0 else -1
                b.address == payer -> 1
                rank(a) != rank(b) -> rank(a).compareTo(rank(b))
                // web3.js legacy uses English collation, v0 preserves insertion order.
                tables == null -> collation.compare(a.address, b.address)
                else -> 0
            }
        })
        val signers = static.filter { it.signer }.map { it.address }
        require(signers.size <= if (tables == null) 127 else 255) { "Too many signers" }
        val all = static.map { it.address } + writableLoaded + readonlyLoaded
        val indexes = all.withIndex().associate { it.value to it.index }
        val out = ByteArrayOutputStream()
        if (tables != null) out.write(128)
        out.write(signers.size)
        out.write(static.count { it.signer && !it.writable })
        out.write(static.count { !it.signer && !it.writable })
        out.write(shortVec(static.size))
        static.forEach { out.write(Base58.publicKey(it.address)) }
        out.write(hash)
        out.write(shortVec(instructions.size))
        for (ix in instructions) {
            out.write(indexes.getValue(ix.programId))
            out.write(shortVec(ix.accounts.size))
            ix.accounts.forEach { out.write(indexes.getValue(it.pubkey)) }
            val data = ix.data
            out.write(shortVec(data.size))
            out.write(data)
        }
        if (tables != null) {
            out.write(shortVec(lookups.size))
            for (lookup in lookups) {
                out.write(Base58.publicKey(lookup.table.key))
                out.write(shortVec(lookup.writable.size))
                lookup.writable.forEach { out.write(it) }
                out.write(shortVec(lookup.readonly.size))
                lookup.readonly.forEach { out.write(it) }
            }
        }
        val message = out.toByteArray()
        val wire = shortVec(signers.size) + ByteArray(signers.size * 64) + message
        require(wire.size <= 1232) { "Transaction exceeds the 1232-byte packet limit" }
        return UnsignedTransaction(message, wire, signers)
    }
}
