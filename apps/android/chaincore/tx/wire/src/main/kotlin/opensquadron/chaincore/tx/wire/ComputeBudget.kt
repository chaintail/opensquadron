package opensquadron.chaincore.tx.wire

/** Limits are selected by the caller from simulation; prices remain exact decimal integers. */
object ComputeBudget {
    const val PROGRAM_ID = "ComputeBudget111111111111111111111111111111"

    fun unitLimit(units: Int): TransactionInstruction {
        require(units in 1..1_400_000) { "Invalid compute unit limit" }
        return instruction(2, littleEndian(units.toLong(), 4))
    }

    fun heapFrame(bytes: Int): TransactionInstruction {
        require(bytes in 32768..262144 && bytes % 1024 == 0) { "Invalid heap frame size" }
        return instruction(1, littleEndian(bytes.toLong(), 4))
    }

    fun unitPrice(microLamports: String): TransactionInstruction = instruction(3, u64(microLamports))

    fun instructions(units: Int? = null, heapBytes: Int? = null, microLamports: String? = null): List<TransactionInstruction> =
        listOfNotNull(units?.let { unitLimit(it) }, heapBytes?.let { heapFrame(it) }, microLamports?.let { unitPrice(it) })

    private fun instruction(tag: Int, payload: ByteArray): TransactionInstruction =
        TransactionInstruction(PROGRAM_ID, emptyList(), byteArrayOf(tag.toByte()) + payload)
}
