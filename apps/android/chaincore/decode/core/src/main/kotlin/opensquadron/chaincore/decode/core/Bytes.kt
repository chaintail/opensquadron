package opensquadron.chaincore.decode.core

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Base64
import opensquadron.chaincore.rpc.Base58

/** Unsigned amounts stay integers until exact decimal placement at the display boundary. */
fun rawAmount(raw: BigInteger, decimals: Long): String {
    require(raw.signum() >= 0 && decimals in 0..255) { "Invalid raw amount or decimals" }
    if (decimals == 0L) return raw.toString()
    val digits = raw.toString().padStart(decimals.toInt() + 1, '0')
    val fraction = digits.takeLast(decimals.toInt()).trimEnd('0')
    return digits.dropLast(decimals.toInt()) + if (fraction.isEmpty()) "" else ".$fraction"
}

internal fun decodeBase64(text: String): ByteArray = Base64.getDecoder().decode(text).also {
    require(Base64.getEncoder().encodeToString(it) == text) { "Expected canonical base64" }
}

internal fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 255) }

internal fun utf8(bytes: ByteArray): String = Charsets.UTF_8.newDecoder()
    .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
    .decode(ByteBuffer.wrap(bytes)).toString()

/** All on-chain lengths are bounded before allocation. No signed Long holds a u64. */
internal class Cursor(private val bytes: ByteArray) {
    private var offset = 0
    val remaining: Int get() = bytes.size - offset
    fun take(length: Int): ByteArray {
        require(length in 0..remaining) { "Truncated instruction or message" }
        return bytes.copyOfRange(offset, offset + length).also { offset += length }
    }
    fun byte(): Int = take(1)[0].toInt() and 255
    fun uint(width: Int): BigInteger = BigInteger(1, take(width).reversedArray())
    fun u32(): Long = uint(4).toLong()
    fun u64(): BigInteger = uint(8)
    fun key(): String = Base58.encode(take(32))
    fun bool(): Boolean = byte().also { require(it <= 1) { "Invalid bool" } } == 1
    fun <T> option(read: () -> T): T? = when (byte()) {
        0 -> null
        1 -> read()
        else -> throw IllegalArgumentException("Invalid option tag")
    }
    fun count(width: Int, minBytes: Int = 1, max: Int = Int.MAX_VALUE): Int {
        val size = uint(width)
        require(size <= BigInteger.valueOf(minOf(max, remaining / minBytes).toLong())) { "Invalid vector length" }
        return size.toInt()
    }
    fun seed(): String = utf8(take(count(8, max = 32)))
    fun end() { require(remaining == 0) { "Trailing instruction or message bytes" } }
}
