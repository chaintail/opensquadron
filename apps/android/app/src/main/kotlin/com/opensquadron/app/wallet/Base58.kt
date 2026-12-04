package com.opensquadron.app.wallet

/** Bitcoin-alphabet base58, as Solana writes addresses and signatures. */
internal object Base58 {
    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

    fun encode(input: ByteArray): String {
        if (input.isEmpty()) return ""
        var zeros = 0
        while (zeros < input.size && input[zeros].toInt() == 0) zeros++
        val digits = input.copyOf()
        val out = CharArray(input.size * 2)
        var outStart = out.size
        var start = zeros
        while (start < digits.size) {
            var remainder = 0
            for (i in start until digits.size) {
                val value = (remainder shl 8) or (digits[i].toInt() and 0xff)
                digits[i] = (value / 58).toByte()
                remainder = value % 58
            }
            out[--outStart] = ALPHABET[remainder]
            while (start < digits.size && digits[start].toInt() == 0) start++
        }
        repeat(zeros) { out[--outStart] = ALPHABET[0] }
        return String(out, outStart, out.size - outStart)
    }
}
