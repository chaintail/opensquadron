package opensquadron.chaincore.tx.create

import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** Accounts come from the locally decoded, verified ConfigTransaction, never a compile service. */
object ConfigExecuteBuilder {
    fun instruction(multisig: String, index: String, member: String, rentPayer: String? = null,
                    remainingAccounts: List<AccountMeta> = emptyList()): TransactionInstruction = instruction(
        "config_transaction_execute", listOf(AccountMeta(multisig, isWritable = true), AccountMeta(member, isSigner = true),
            AccountMeta(SquadsPda.proposal(multisig, index).pubkey, isWritable = true),
            AccountMeta(SquadsPda.transaction(multisig, index).pubkey),
            // Anchor encodes each absent optional account as the Squads program ID.
            if (rentPayer == null) AccountMeta(SquadsPda.PROGRAM_ID) else AccountMeta(rentPayer, true, true),
            AccountMeta(if (rentPayer == null) SquadsPda.PROGRAM_ID else SquadsPda.SYSTEM_PROGRAM)) + remainingAccounts)

    fun transaction(multisig: String, index: String, member: String, blockhash: String, rentPayer: String? = null,
                    remainingAccounts: List<AccountMeta> = emptyList(), computeUnits: Int? = null,
                    microLamports: String? = null): UnsignedTransaction = phoneTransaction(member, blockhash,
        ComputeBudget.instructions(computeUnits, microLamports = microLamports) +
            instruction(multisig, index, member, rentPayer, remainingAccounts))
}
