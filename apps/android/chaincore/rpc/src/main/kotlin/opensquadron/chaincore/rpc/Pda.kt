package opensquadron.chaincore.rpc

import java.math.BigInteger
import java.security.MessageDigest

/** Local SHA-256 PDA derivation. BigInteger handles public coordinates only. */
object Pda {
    private val p = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val d = BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(p)).mod(p)
    private val legendreExponent = p.subtract(BigInteger.ONE).shiftRight(1)
    private val marker = "ProgramDerivedAddress".toByteArray(Charsets.US_ASCII)

    class OnCurveException : IllegalArgumentException("Seeds produce an on-curve address")

    /** Compressed Edwards-Y decompression test with web3.js/noble's canonical encoding rules. */
    fun isOnCurve(bytes: ByteArray): Boolean {
        if (bytes.size != 32) return false
        val yBytes = bytes.copyOf()
        yBytes[31] = (yBytes[31].toInt() and 0x7f).toByte()
        val y = BigInteger(1, yBytes.reversedArray())
        if (y >= p) return false
        val y2 = y.multiply(y).mod(p)
        val numerator = y2.subtract(BigInteger.ONE).mod(p)
        val denominator = d.multiply(y2).add(BigInteger.ONE).mod(p)
        if (denominator == BigInteger.ZERO) return false
        val x2 = numerator.multiply(denominator.modInverse(p)).mod(p)
        if (x2 == BigInteger.ZERO) return (bytes[31].toInt() and 0x80) == 0
        return x2.modPow(legendreExponent, p) == BigInteger.ONE
    }

    fun createProgramAddress(seeds: List<ByteArray>, programId: String): String {
        require(seeds.size <= 16 && seeds.all { it.size <= 32 }) { "At most 16 seeds of at most 32 bytes" }
        val program = Base58.address(programId)
        val digest = MessageDigest.getInstance("SHA-256")
        seeds.forEach { digest.update(it) }
        digest.update(program)
        val bytes = digest.digest(marker)
        if (isOnCurve(bytes)) throw OnCurveException()
        return Base58.encode(bytes)
    }

    /** Bump is the final seed; at most 15 caller seeds leave room for it. */
    fun findProgramAddress(seeds: List<ByteArray>, programId: String): Pair<String, Int> {
        require(seeds.size < 16 && seeds.all { it.size <= 32 }) { "At most 15 seeds of at most 32 bytes" }
        Base58.address(programId)
        for (bump in 255 downTo 0) {
            try {
                return createProgramAddress(seeds + listOf(byteArrayOf(bump.toByte())), programId) to bump
            } catch (_: OnCurveException) {
                // Only an on-curve digest advances the bump; invalid input is never swallowed.
            }
        }
        error("No off-curve program address found")
    }
}
