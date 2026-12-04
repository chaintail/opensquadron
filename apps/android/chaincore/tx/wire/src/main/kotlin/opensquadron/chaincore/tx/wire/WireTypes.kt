package opensquadron.chaincore.tx.wire

/** Native wire primitives, independent of the generated product/API models. */
data class AccountMeta(val pubkey: String, val isSigner: Boolean = false, val isWritable: Boolean = false)

class TransactionInstruction(val programId: String, accounts: List<AccountMeta>, data: ByteArray) {
    val accounts: List<AccountMeta> = accounts.toList()
    private val payload = data.copyOf()
    val data: ByteArray get() = payload.copyOf()
}

/** Addresses decoded locally from an ALT account verified against both signing RPCs. */
class AddressLookupTable(val key: String, addresses: List<String>) {
    val addresses: List<String> = addresses.toList()
    init {
        Base58.publicKey(key)
        require(addresses.size <= 256) { "An address lookup table holds at most 256 addresses" }
        addresses.forEach { Base58.publicKey(it) }
    }
}

class UnsignedTransaction internal constructor(message: ByteArray, wire: ByteArray, requiredSigners: List<String>) {
    private val messageBytes = message.copyOf()
    private val wireBytes = wire.copyOf()
    val message: ByteArray get() = messageBytes.copyOf()
    val wire: ByteArray get() = wireBytes.copyOf()
    val requiredSigners: List<String> = requiredSigners.toList()
}
