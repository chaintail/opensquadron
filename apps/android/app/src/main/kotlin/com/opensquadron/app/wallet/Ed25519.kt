package com.opensquadron.app.wallet

import java.math.BigInteger
import java.security.MessageDigest

/**
 * Pure-Kotlin RFC 8032 Ed25519 signature verification with strict canonical checks.
 *
 * Uses [BigInteger] over public values only (no private key material) and standard SHA-512 so
 * verification behaves identically across Android API 26+ and JVM 17/21 without depending on
 * platform JCA Ed25519 provider availability.
 */
internal object Ed25519 {
    private val ZERO = BigInteger.ZERO
    private val ONE = BigInteger.ONE
    private val TWO = BigInteger.TWO

    private val P = ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val L = ONE.shiftLeft(252).add(BigInteger("27742317777372353535851937790883648493"))
    private val D = BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P)
    private val TWO_D = TWO.multiply(D).mod(P)
    private val SQRT_MINUS_ONE = TWO.modPow(P.subtract(ONE).shiftRight(2), P)
    private val SQRT_EXP = P.add(BigInteger.valueOf(3)).shiftRight(3)

    private val BASE_X = BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202")
    private val BASE_Y = BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960")

    private data class Point(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger)

    private val IDENTITY = Point(ZERO, ONE, ONE, ZERO)
    private val BASE = Point(BASE_X, BASE_Y, ONE, BASE_X.multiply(BASE_Y).mod(P))

    /**
     * Returns true iff [signature] (64 bytes) is a canonical Ed25519 signature over [message] by
     * [publicKey] (32 bytes): canonical `S < L`, canonical non-torsion `A`, canonical `R`, and
     * `[S]B == R + [H(R || A || M) mod L]A`.
     */
    fun verify(publicKey: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
        if (publicKey.size != 32 || signature.size != 64) return false

        val rBytes = signature.copyOfRange(0, 32)
        val sBytes = signature.copyOfRange(32, 64)
        val s = fromLittleEndian(sBytes)
        if (s >= L) return false

        val aPoint = decodePoint(publicKey) ?: return false
        if (isSmallOrder(aPoint)) return false
        val rPoint = decodePoint(rBytes) ?: return false
        if (isSmallOrder(rPoint)) return false

        val digest = MessageDigest.getInstance("SHA-512").apply {
            update(rBytes)
            update(publicKey)
            update(message)
        }.digest()
        val k = fromLittleEndian(digest).mod(L)

        val lhs = scalarMul(BASE, s)
        val rhs = add(rPoint, scalarMul(aPoint, k))
        return equalPoints(lhs, rhs)
    }

    private fun fromLittleEndian(bytes: ByteArray): BigInteger = BigInteger(1, bytes.reversedArray())

    private fun decodePoint(encoded: ByteArray): Point? {
        if (encoded.size != 32) return null
        val yBytes = encoded.copyOf()
        val xSign = (yBytes[31].toInt() ushr 7) and 1
        yBytes[31] = (yBytes[31].toInt() and 0x7f).toByte()
        val y = fromLittleEndian(yBytes)
        if (y >= P) return null

        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(ONE).mod(P)
        val v = D.multiply(y2).add(ONE).mod(P)
        if (v == ZERO) return null

        val x2 = u.multiply(v.modInverse(P)).mod(P)
        val x: BigInteger = if (x2 == ZERO) {
            if (xSign == 1) return null
            ZERO
        } else {
            var candidate = x2.modPow(SQRT_EXP, P)
            if (candidate.multiply(candidate).mod(P) != x2) {
                candidate = candidate.multiply(SQRT_MINUS_ONE).mod(P)
                if (candidate.multiply(candidate).mod(P) != x2) return null
            }
            val isOdd = if (candidate.testBit(0)) 1 else 0
            if (isOdd != xSign) P.subtract(candidate) else candidate
        }
        return Point(x, y, ONE, x.multiply(y).mod(P))
    }

    private fun add(p1: Point, p2: Point): Point {
        val a = p1.y.subtract(p1.x).multiply(p2.y.subtract(p2.x)).mod(P)
        val b = p1.y.add(p1.x).multiply(p2.y.add(p2.x)).mod(P)
        val c = TWO_D.multiply(p1.t).mod(P).multiply(p2.t).mod(P)
        val dd = TWO.multiply(p1.z).multiply(p2.z).mod(P)
        val e = b.subtract(a).mod(P)
        val f = dd.subtract(c).mod(P)
        val g = dd.add(c).mod(P)
        val h = b.add(a).mod(P)
        return Point(
            x = e.multiply(f).mod(P),
            y = g.multiply(h).mod(P),
            z = f.multiply(g).mod(P),
            t = e.multiply(h).mod(P),
        )
    }

    private fun scalarMul(point: Point, scalar: BigInteger): Point {
        var result = IDENTITY
        var current = point
        val bits = scalar.bitLength()
        for (i in 0 until bits) {
            if (scalar.testBit(i)) {
                result = add(result, current)
            }
            current = add(current, current)
        }
        return result
    }

    private fun isSmallOrder(point: Point): Boolean {
        val p2 = add(point, point)
        val p4 = add(p2, p2)
        val p8 = add(p4, p4)
        return equalPoints(p8, IDENTITY)
    }

    private fun equalPoints(p1: Point, p2: Point): Boolean {
        if (p1.z == ZERO || p2.z == ZERO) return false
        val xEqual = p1.x.multiply(p2.z).subtract(p2.x.multiply(p1.z)).mod(P) == ZERO
        val yEqual = p1.y.multiply(p2.z).subtract(p2.y.multiply(p1.z)).mod(P) == ZERO
        return xEqual && yEqual
    }
}
