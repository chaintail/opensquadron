package opensquadron.chaincore.tx.wire

import java.math.BigInteger
import java.security.MessageDigest

/** Public PDA derivation only. This code never accepts a private key. */
object SquadsPda {
    const val PROGRAM_ID = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"
    const val SYSTEM_PROGRAM = "11111111111111111111111111111111"
    data class Address(val pubkey: String, val bump: Int)
    private val prefix = "multisig".toByteArray(Charsets.UTF_8)
    private val field = BigInteger.TWO.pow(255).subtract(BigInteger.valueOf(19))
    private val d = BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(field)).mod(field)

    fun transaction(multisig: String, index: String): Address = find(listOf(
        prefix, Base58.publicKey(multisig), "transaction".toByteArray(), u64(index),
    ))

    fun proposal(multisig: String, index: String): Address = find(listOf(
        prefix, Base58.publicKey(multisig), "transaction".toByteArray(), u64(index), "proposal".toByteArray(),
    ))

    /** Batch children have one-based u32 ordinals, independent of the parent's u64 index. */
    fun batchTransaction(multisig: String, batchIndex: String, ordinal: Long): Address {
        require(ordinal in 1L..0xffff_ffffL) { "Invalid batch item number" }
        return find(listOf(
            prefix, Base58.publicKey(multisig), "transaction".toByteArray(), u64(batchIndex),
            "batch_transaction".toByteArray(), littleEndian(ordinal, 4),
        ))
    }

    fun vault(multisig: String, index: Int): Address {
        require(index in 0..255) { "Invalid vault index" }
        return find(listOf(prefix, Base58.publicKey(multisig), "vault".toByteArray(), byteArrayOf(index.toByte())))
    }

    fun ephemeral(transaction: String, index: Int): Address {
        require(index in 0..255) { "Invalid ephemeral signer index" }
        return find(listOf(prefix, Base58.publicKey(transaction), "ephemeral_signer".toByteArray(), byteArrayOf(index.toByte())))
    }

    private fun find(seeds: List<ByteArray>): Address {
        val program = Base58.publicKey(PROGRAM_ID)
        for (bump in 255 downTo 0) {
            val digest = MessageDigest.getInstance("SHA-256")
            seeds.forEach { digest.update(it) }
            digest.update(bump.toByte())
            digest.update(program)
            val bytes = digest.digest("ProgramDerivedAddress".toByteArray(Charsets.UTF_8))
            if (!onCurve(bytes)) return Address(Base58.encode(bytes), bump)
        }
        error("No viable PDA bump")
    }

    // A compressed Ed25519 point exists iff x²=(y²-1)/(dy²+1) has a square root.
    // Solana's decompression accepts noncanonical field representatives; reduce y mod p.
    private fun onCurve(bytes: ByteArray): Boolean {
        val encoded = bytes.copyOf()
        encoded[31] = (encoded[31].toInt() and 127).toByte()
        val y = BigInteger(1, encoded.reversedArray()).mod(field)
        val yy = y.multiply(y).mod(field)
        val denominator = d.multiply(yy).add(BigInteger.ONE).mod(field)
        if (denominator == BigInteger.ZERO) return false
        val xSquared = yy.subtract(BigInteger.ONE).multiply(denominator.modInverse(field)).mod(field)
        return xSquared == BigInteger.ZERO ||
            xSquared.modPow(field.subtract(BigInteger.ONE).divide(BigInteger.TWO), field) == BigInteger.ONE
    }
}
