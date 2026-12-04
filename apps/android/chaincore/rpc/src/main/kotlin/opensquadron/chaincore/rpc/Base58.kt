package opensquadron.chaincore.rpc

import java.math.BigInteger

/** Bitcoin/Solana Base58, including every leading zero byte. No key material is generated. */
object Base58 {
    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    private val radix = BigInteger.valueOf(58)

    fun encode(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""
        var value = BigInteger(1, bytes)
        val digits = StringBuilder()
        while (value.signum() != 0) {
            val parts = value.divideAndRemainder(radix)
            digits.append(ALPHABET[parts[1].toInt()])
            value = parts[0]
        }
        repeat(bytes.takeWhile { it == 0.toByte() }.size) { digits.append('1') }
        return digits.reverse().toString()
    }

    fun decode(text: String): ByteArray {
        require(text.length <= 16384) { "Base58 input is too large" }
        if (text.isEmpty()) return byteArrayOf()
        var value = BigInteger.ZERO
        for (c in text) {
            val digit = ALPHABET.indexOf(c)
            require(digit >= 0) { "Invalid Base58 character" }
            value = value.multiply(radix).add(BigInteger.valueOf(digit.toLong()))
        }
        val magnitude = if (value.signum() == 0) byteArrayOf() else
            value.toByteArray().let { if (it[0] == 0.toByte()) it.copyOfRange(1, it.size) else it }
        return ByteArray(text.takeWhile { it == '1' }.length) + magnitude
    }

    fun address(text: String): ByteArray {
        require(text.length in 32..44) { "Invalid address length" }
        return decode(text).also { require(it.size == 32) { "Address must decode to 32 bytes" } }
    }

    fun signature(text: String): ByteArray {
        require(text.length in 64..88) { "Invalid signature length" }
        return decode(text).also { require(it.size == 64) { "Signature must decode to 64 bytes" } }
    }
}
