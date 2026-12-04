package opensquadron.chaincore.tx.wire

import java.io.ByteArrayOutputStream
import java.math.BigInteger

object Base58 {
    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    private val radix = BigInteger.valueOf(58)

    fun decode(text: String): ByteArray {
        require(text.isNotEmpty() && text.length <= 44) { "Expected a base58 public key" }
        var value = BigInteger.ZERO
        for (character in text) {
            val digit = ALPHABET.indexOf(character)
            require(digit >= 0) { "Invalid base58 character" }
            value = value.multiply(radix).add(BigInteger.valueOf(digit.toLong()))
        }
        val magnitude = if (value == BigInteger.ZERO) byteArrayOf() else value.toByteArray().let {
            if (it[0] == 0.toByte()) it.copyOfRange(1, it.size) else it
        }
        return ByteArray(text.takeWhile { it == '1' }.length) + magnitude
    }

    fun publicKey(text: String): ByteArray = decode(text).also {
        require(it.size == 32) { "Public keys and blockhashes must encode exactly 32 bytes" }
    }

    fun encode(bytes: ByteArray): String {
        var value = BigInteger(1, bytes)
        val digits = StringBuilder()
        while (value.signum() != 0) {
            val result = value.divideAndRemainder(radix)
            digits.append(ALPHABET[result[1].toInt()])
            value = result[0]
        }
        return "1".repeat(bytes.takeWhile { it == 0.toByte() }.size) + digits.reverse()
    }
}

/** Solana compact-u16 lengths; distinct from Squads' SmallVec and Borsh lengths. */
fun shortVec(value: Int): ByteArray {
    require(value in 0..65535) { "Compact-u16 overflow" }
    var remaining = value
    val out = ByteArrayOutputStream()
    do {
        val low = remaining and 127
        remaining = remaining ushr 7
        out.write(low or if (remaining != 0) 128 else 0)
    } while (remaining != 0)
    return out.toByteArray()
}

internal fun littleEndian(value: Long, bytes: Int): ByteArray =
    ByteArray(bytes) { (value ushr (it * 8)).toByte() }

internal fun u64(value: String): ByteArray {
    require(value.matches(Regex("0|[1-9][0-9]{0,19}"))) { "Expected a canonical decimal u64" }
    val integer = BigInteger(value)
    require(integer.bitLength() <= 64) { "u64 overflow" }
    return ByteArray(8) { integer.shiftRight(8 * it).toByte() }
}

/** Bounded reads: no allocation or iteration from an unchecked on-chain length. */
internal class BorshReader(private val bytes: ByteArray) {
    private var offset = 0
    val remaining: Int get() = bytes.size - offset
    fun read(size: Int): ByteArray {
        require(size >= 0 && size <= remaining) { "Truncated VaultTransaction" }
        return bytes.copyOfRange(offset, offset + size).also { offset += size }
    }
    fun byte(): Int = read(1)[0].toInt() and 255
    fun count(max: Int, elementBytes: Int = 1): Int {
        val length = read(4).withIndex().fold(0L) { n, (i, b) -> n or ((b.toLong() and 255) shl (i * 8)) }
        require(length <= max && length <= remaining / elementBytes) { "Invalid Borsh vector length" }
        return length.toInt()
    }
    fun key(): String = Base58.encode(read(32))
}
