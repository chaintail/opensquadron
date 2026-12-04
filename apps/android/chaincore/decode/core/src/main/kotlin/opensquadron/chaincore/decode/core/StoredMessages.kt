package opensquadron.chaincore.decode.core

import java.util.Base64
import opensquadron.chaincore.accounts.StoredAddressTableLookup
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.AddressLookupTable

/** Local stored-message resolution, following the MIT describe port (see LICENSE.public-v4-client).
 * Tables must come from the same two-endpoint verified signing read as the VaultTransaction.
 * No network, server cache or fallback lookup is used here. Missing tables abort the whole message.
 */
object StoredMessages {
    enum class Encoding { BORSH, COMPACT }

    fun parse(bytes: ByteArray, encoding: Encoding = Encoding.BORSH): StoredMessage {
        val r = Cursor(bytes)
        fun count(compactWidth: Int = 1, minBytes: Int = 1, max: Int = Int.MAX_VALUE): Int =
            r.count(if (encoding == Encoding.BORSH) 4 else compactWidth, minBytes, max)
        val signers = r.byte()
        val writableSigners = r.byte()
        val writableNonSigners = r.byte()
        val keys = List(count(minBytes = 32, max = 256)) { r.key() }
        val instructions = List(count(minBytes = if (encoding == Encoding.BORSH) 9 else 4)) {
            StoredInstruction(r.byte(), List(count()) { r.byte() }, List(count(2)) { r.byte() })
        }
        val lookups = List(count(minBytes = if (encoding == Encoding.BORSH) 40 else 34, max = 256)) {
            StoredAddressTableLookup(r.key(), List(count(max = 256)) { r.byte() }, List(count(max = 256)) { r.byte() })
        }
        r.end()
        return StoredMessage(signers, writableSigners, writableNonSigners, keys, instructions, lookups)
    }

    fun decompile(bytes: ByteArray, lookupTables: List<AddressLookupTable> = emptyList(),
                  encoding: Encoding = Encoding.BORSH): List<Ix> = decompile(parse(bytes, encoding), lookupTables)

    fun decompile(message: StoredMessage, lookupTables: List<AddressLookupTable> = emptyList()): List<Ix> {
        val staticCount = message.accountKeys.size
        require(staticCount in 1..256 && message.numSigners in 0..minOf(255, staticCount) &&
            message.numWritableSigners in 0..message.numSigners &&
            message.numWritableNonSigners in 0..minOf(255, staticCount - message.numSigners)) { "Invalid stored-message header" }
        message.accountKeys.forEach { Base58.address(it) }
        require(message.accountKeys.distinct().size == staticCount) { "Duplicate static account keys" }
        require(lookupTables.map { it.key }.distinct().size == lookupTables.size) { "Duplicate supplied lookup table" }
        require(message.addressTableLookups.map { it.accountKey }.distinct().size == message.addressTableLookups.size) {
            "Duplicate stored lookup table"
        }
        val tables = lookupTables.associateBy { it.key }
        val writable = mutableListOf<String>()
        val readonly = mutableListOf<String>()
        for (lookup in message.addressTableLookups) {
            Base58.address(lookup.accountKey)
            val table = requireNotNull(tables[lookup.accountKey]) { "Missing lookup table ${lookup.accountKey}" }
            fun append(indexes: List<Int>, destination: MutableList<String>) {
                for (index in indexes) {
                    require(index in 0..255 && index < table.addresses.size) { "Invalid lookup index $index" }
                    require(staticCount + writable.size + readonly.size < 256) { "Message exceeds 256 accounts" }
                    destination.add(table.addresses[index])
                }
            }
            append(lookup.writableIndexes, writable)
            append(lookup.readonlyIndexes, readonly)
        }
        // All tables' writable addresses precede all tables' readonly addresses.
        val keys = message.accountKeys + writable + readonly
        fun addressAt(index: Int): Address {
            require(index in keys.indices && index <= 255) { "Invalid message account index $index" }
            return Address(keys[index])
        }
        return message.instructions.map { ix ->
            require(ix.data.all { it in 0..255 }) { "Invalid instruction data byte" }
            Ix(addressAt(ix.programIdIndex), ix.accountIndexes.map { index ->
                IxKey(addressAt(index), index < message.numSigners,
                    if (index < staticCount) index < message.numWritableSigners ||
                        (index >= message.numSigners && index < message.numSigners + message.numWritableNonSigners)
                    else index < staticCount + writable.size)
            }, Base64.getEncoder().encodeToString(ix.data.map { it.toByte() }.toByteArray()))
        }
    }
}
