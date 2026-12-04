package opensquadron.chaincore.tx.vote

import java.io.ByteArrayOutputStream
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** Builds only one vote. Approve-and-execute belongs to the separate time-lock-aware flow. */
object VoteBuilder {
    fun approve(multisig: String, index: String, member: String, memo: String? = null): TransactionInstruction =
        build(multisig, index, member, memo, byteArrayOf(144.toByte(), 37, 164.toByte(), 136.toByte(), 188.toByte(), 216.toByte(), 42, 248.toByte()), false)

    fun reject(multisig: String, index: String, member: String, memo: String? = null): TransactionInstruction =
        build(multisig, index, member, memo, byteArrayOf(243.toByte(), 62, 134.toByte(), 156.toByte(), 230.toByte(), 106, 246.toByte(), 135.toByte()), false)

    fun cancel(multisig: String, index: String, member: String, memo: String? = null): TransactionInstruction =
        build(multisig, index, member, memo, byteArrayOf(205.toByte(), 41, 194.toByte(), 61, 220.toByte(), 139.toByte(), 16, 247.toByte()), true)

    fun transaction(multisig: String, index: String, member: String, vote: String, blockhash: String,
                    memo: String? = null, computeUnits: Int? = null, microLamports: String? = null): UnsignedTransaction {
        val ix = when (vote) {
            "approve" -> approve(multisig, index, member, memo)
            "reject" -> reject(multisig, index, member, memo)
            "cancel" -> cancel(multisig, index, member, memo)
            else -> throw IllegalArgumentException("Unknown vote")
        }
        return SolanaWire.legacy(member, blockhash, ComputeBudget.instructions(computeUnits, microLamports = microLamports) + ix)
    }

    private fun build(multisig: String, index: String, member: String, memo: String?, discriminator: ByteArray,
                      cancel: Boolean): TransactionInstruction {
        Base58.publicKey(member)
        val accounts = mutableListOf(
            AccountMeta(multisig), AccountMeta(member, isSigner = true, isWritable = true),
            AccountMeta(SquadsPda.proposal(multisig, index).pubkey, isWritable = true),
        )
        if (cancel) accounts.add(AccountMeta(SquadsPda.SYSTEM_PROGRAM))
        val out = ByteArrayOutputStream()
        out.write(discriminator)
        out.write(if (memo == null) 0 else 1)
        if (memo != null) {
            val utf8 = memo.toByteArray(Charsets.UTF_8)
            require(utf8.size <= 1232) { "Memo exceeds the transaction packet limit" }
            out.write(ByteArray(4) { (utf8.size ushr (8 * it)).toByte() })
            out.write(utf8)
        }
        return TransactionInstruction(SquadsPda.PROGRAM_ID, accounts, out.toByteArray())
    }
}
