package opensquadron.chaincore.tx.create

import java.io.ByteArrayOutputStream
import opensquadron.chaincore.accounts.StoredAddressTableLookup
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.TransactionInstruction

/** Squads SmallVec (fixed u8/u16 lengths), distinct from Solana compact-u16 and stored Borsh. */
object MessageCodec {
    private data class Key(val address: String, var signer: Boolean = false, var writable: Boolean = false)

    fun compile(vault: String, instructions: List<TransactionInstruction>,
                lookupTables: List<AddressLookupTable> = emptyList()): StoredMessage {
        val keys = linkedMapOf<String, Key>()
        fun insert(address: String): Key {
            Base58.publicKey(address)
            return keys.getOrPut(address) { Key(address) }
        }
        insert(vault).also { it.signer = true; it.writable = true }
        for (ix in instructions) {
            // CPI program IDs may be loaded from tables, unlike outer Solana program IDs.
            insert(ix.programId)
            ix.accounts.forEach { account -> insert(account.pubkey).also {
                it.signer = it.signer || account.isSigner
                it.writable = it.writable || account.isWritable
            } }
        }
        require(keys.size <= 256) { "Message references more than 256 accounts" }
        require(lookupTables.map { it.key }.distinct().size == lookupTables.size) { "Duplicate lookup tables" }
        val writableLoaded = mutableListOf<String>()
        val readonlyLoaded = mutableListOf<String>()
        val lookups = lookupTables.mapNotNull { table ->
            fun drain(writable: Boolean, loaded: MutableList<String>): List<Int> {
                val indexes = mutableListOf<Int>()
                val iterator = keys.iterator()
                while (iterator.hasNext()) {
                    val (address, key) = iterator.next()
                    if (key.signer || key.writable != writable) continue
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
            if (writable.isEmpty() && readonly.isEmpty()) null
            else StoredAddressTableLookup(table.key, writable, readonly)
        }
        val static = keys.values.sortedBy { (if (it.signer) 0 else 2) + (if (it.writable) 0 else 1) }
        val all = static.map { it.address } + writableLoaded + readonlyLoaded
        val indexes = all.withIndex().associate { it.value to it.index }
        return StoredMessage(static.count { it.signer }, static.count { it.signer && it.writable },
            static.count { !it.signer && it.writable }, static.map { it.address },
            instructions.map { ix -> StoredInstruction(indexes.getValue(ix.programId),
                ix.accounts.map { indexes.getValue(it.pubkey) }, ix.data.map { it.toInt() and 255 }) }, lookups)
            .also { validate(it) }
    }

    fun compact(message: StoredMessage): ByteArray = encode(message, stored = false)
    fun storedBorsh(message: StoredMessage): ByteArray = encode(message, stored = true)
    fun decodeCompact(bytes: ByteArray): StoredMessage = decode(bytes, stored = false)
    fun decodeStoredBorsh(bytes: ByteArray): StoredMessage = decode(bytes, stored = true)

    private fun validate(message: StoredMessage) {
        fun byte(value: Int) { require(value in 0..255) { "SmallVec u8 overflow" } }
        byte(message.numSigners); byte(message.numWritableSigners); byte(message.numWritableNonSigners)
        byte(message.accountKeys.size); byte(message.instructions.size); byte(message.addressTableLookups.size)
        require(message.numWritableSigners <= message.numSigners && message.numSigners <= message.accountKeys.size &&
            message.numWritableNonSigners <= message.accountKeys.size - message.numSigners) { "Invalid message header" }
        message.accountKeys.forEach { Base58.publicKey(it) }
        require(message.accountKeys.distinct().size == message.accountKeys.size) { "Duplicate static keys" }
        require(message.addressTableLookups.map { it.accountKey }.distinct().size == message.addressTableLookups.size) {
            "Duplicate message lookup tables"
        }
        var total = message.accountKeys.size
        for (lookup in message.addressTableLookups) {
            Base58.publicKey(lookup.accountKey)
            byte(lookup.writableIndexes.size); byte(lookup.readonlyIndexes.size)
            val indexes = lookup.writableIndexes + lookup.readonlyIndexes
            indexes.forEach { byte(it) }
            require(indexes.distinct().size == indexes.size) { "Duplicate lookup index" }
            total += indexes.size
        }
        require(total <= 256) { "Message references more than 256 accounts" }
        for (ix in message.instructions) {
            byte(ix.programIdIndex); byte(ix.accountIndexes.size)
            require(ix.programIdIndex < total && ix.accountIndexes.all { it in 0 until total }) { "Invalid instruction index" }
            require(ix.data.size <= 65535) { "SmallVec u16 overflow" }
            ix.data.forEach { byte(it) }
        }
    }

    private fun encode(message: StoredMessage, stored: Boolean): ByteArray {
        validate(message)
        val out = ByteArrayOutputStream()
        fun length(value: Int, width: Int = 1) { out.write(le(value.toLong(), if (stored) 4 else width)) }
        out.write(message.numSigners); out.write(message.numWritableSigners); out.write(message.numWritableNonSigners)
        length(message.accountKeys.size)
        message.accountKeys.forEach { out.write(Base58.publicKey(it)) }
        length(message.instructions.size)
        for (ix in message.instructions) {
            out.write(ix.programIdIndex)
            length(ix.accountIndexes.size); ix.accountIndexes.forEach { out.write(it) }
            length(ix.data.size, 2); ix.data.forEach { out.write(it) }
        }
        length(message.addressTableLookups.size)
        for (lookup in message.addressTableLookups) {
            out.write(Base58.publicKey(lookup.accountKey))
            length(lookup.writableIndexes.size); lookup.writableIndexes.forEach { out.write(it) }
            length(lookup.readonlyIndexes.size); lookup.readonlyIndexes.forEach { out.write(it) }
        }
        return out.toByteArray()
    }

    private fun decode(bytes: ByteArray, stored: Boolean): StoredMessage {
        var offset = 0
        fun read(size: Int): ByteArray {
            require(size >= 0 && size <= bytes.size - offset) { "Truncated message" }
            return bytes.copyOfRange(offset, offset + size).also { offset += size }
        }
        fun byte(): Int = read(1)[0].toInt() and 255
        fun length(width: Int = 1, elementSize: Int = 1, max: Int = 255): Int {
            val size = read(if (stored) 4 else width).withIndex().fold(0L) { n, (i, b) ->
                n or ((b.toLong() and 255) shl (8 * i))
            }
            require(size <= max && size <= (bytes.size - offset) / elementSize) { "Invalid message vector length" }
            return size.toInt()
        }
        fun key(): String = Base58.encode(read(32))
        val signers = byte(); val writableSigners = byte(); val writableNonSigners = byte()
        val keys = List(length(elementSize = 32)) { key() }
        val instructions = List(length(elementSize = if (stored) 9 else 4)) {
            val program = byte()
            val accounts = List(length()) { byte() }
            val data = List(length(width = 2, max = 65535)) { byte() }
            StoredInstruction(program, accounts, data)
        }
        val lookups = List(length(elementSize = if (stored) 40 else 34)) {
            StoredAddressTableLookup(key(), List(length()) { byte() }, List(length()) { byte() })
        }
        require(offset == bytes.size) { "Unexpected bytes after message" }
        return StoredMessage(signers, writableSigners, writableNonSigners, keys, instructions, lookups).also { validate(it) }
    }

    /** Resolve only against lookup tables whose bytes the device verified at both signing endpoints. */
    fun resolve(message: StoredMessage, lookupTables: List<AddressLookupTable> = emptyList()): List<TransactionInstruction> {
        validate(message)
        require(lookupTables.map { it.key }.distinct().size == lookupTables.size) { "Duplicate supplied lookup tables" }
        val tables = lookupTables.associateBy { it.key }
        val writable = mutableListOf<String>()
        val readonly = mutableListOf<String>()
        for (lookup in message.addressTableLookups) {
            val table = requireNotNull(tables[lookup.accountKey]) { "Missing lookup table" }
            fun load(indexes: List<Int>, target: MutableList<String>) {
                indexes.forEach {
                    require(it < table.addresses.size) { "Lookup index out of range" }
                    target.add(table.addresses[it])
                }
            }
            load(lookup.writableIndexes, writable); load(lookup.readonlyIndexes, readonly)
        }
        val keys = message.accountKeys + writable + readonly
        require(keys.distinct().size == keys.size) { "Duplicate resolved account keys" }
        return message.instructions.map { ix -> TransactionInstruction(keys[ix.programIdIndex], ix.accountIndexes.map { index ->
            val isWritable = when {
                index < message.numSigners -> index < message.numWritableSigners
                index < message.accountKeys.size -> index - message.numSigners < message.numWritableNonSigners
                else -> index < message.accountKeys.size + writable.size
            }
            AccountMeta(keys[index], index < message.numSigners, isWritable)
        }, ix.data.map { it.toByte() }.toByteArray()) }
    }
}

internal fun le(value: Long, width: Int): ByteArray = ByteArray(width) { (value ushr (8 * it)).toByte() }
