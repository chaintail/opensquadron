package com.opensquadron.app.wallet

/**
 * Just enough of the Solana transaction wire format for the bridge's own checks: the signature
 * slots, the message bytes, the message version and the required signer keys (starting with the
 * fee payer). Full decoding is the verifier's job; these checks make sure the bytes the wallet
 * sees and returns match the cleared message and verify every signature against its signer key.
 */
internal object TransactionWire {
    class Parsed(
        val signatures: List<ByteArray>,
        val message: ByteArray,
        val version: TxVersion,
        val signerKeys: List<ByteArray>,
    ) {
        val feePayer: ByteArray get() = signerKeys[0]
    }

    /** Parses [tx], or returns null when it is not a well-formed legacy or v0 transaction. */
    fun parse(tx: ByteArray): Parsed? {
        val (sigCount, sigStart) = shortVec(tx, 0) ?: return null
        if (sigCount < 1) return null
        val messageStart = sigStart + sigCount * 64
        if (messageStart >= tx.size) return null
        val signatures = (0 until sigCount).map { tx.copyOfRange(sigStart + it * 64, sigStart + (it + 1) * 64) }
        val message = tx.copyOfRange(messageStart, tx.size)

        val first = message[0].toInt() and 0xff
        val version: TxVersion
        val header: Int
        if (first and 0x80 != 0) {
            if (first and 0x7f != 0) return null
            version = TxVersion.V0
            header = 1
        } else {
            version = TxVersion.Legacy
            header = 0
        }
        if (message.size < header + 3) return null
        val requiredSignatures = message[header].toInt() and 0xff
        if (requiredSignatures != sigCount) return null
        val (keyCount, keyStart) = shortVec(message, header + 3) ?: return null
        if (keyCount < requiredSignatures || keyStart + requiredSignatures * 32 > message.size) return null
        val signerKeys = (0 until requiredSignatures).map { idx ->
            val offset = keyStart + idx * 32
            message.copyOfRange(offset, offset + 32)
        }
        return Parsed(signatures, message, version, signerKeys)
    }

    /** A canonical compact-u16 length at [offset]: the value and the offset after it. */
    private fun shortVec(bytes: ByteArray, offset: Int): Pair<Int, Int>? {
        var value = 0
        var shift = 0
        var at = offset
        while (true) {
            if (at >= bytes.size || at - offset >= 3) return null
            val b = bytes[at].toInt() and 0xff
            at++
            value = value or ((b and 0x7f) shl shift)
            if (b and 0x80 == 0) {
                if (at - offset > 1 && b == 0) return null
                break
            }
            shift += 7
        }
        if (value > 0xffff) return null
        return value to at
    }

    fun isEmptySignature(signature: ByteArray): Boolean = signature.all { it.toInt() == 0 }
}
