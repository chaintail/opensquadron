package opensquadron.chaincore.tx.create

import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.tx.execute.ExecuteBuilder
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** Time lock and account bytes must come from the device's verified signing reads.
 * The whole combined transaction still needs execute simulation and hold-to-confirm.
 * A nonzero lock always uses separate approval and execution transactions.
 */
object ApprovalExecutionBuilder {
    fun vault(multisig: String, index: String, member: String, blockhash: String, timeLockSeconds: Long,
              vaultTransactionData: ByteArray, lookupTables: List<AddressLookupTable> = emptyList(),
              memo: String? = null, computeUnits: Int? = null, heapBytes: Int? = null,
              microLamports: String? = null, prelude: List<TransactionInstruction> = emptyList()): UnsignedTransaction {
        require(timeLockSeconds == 0L) { "Approve and execute requires time lock 0" }
        require(prelude.none { it.programId == SquadsPda.PROGRAM_ID || it.programId == ComputeBudget.PROGRAM_ID }) {
            "The venue prelude cannot add Squads or compute-budget instructions"
        }
        val execute = ExecuteBuilder.instruction(multisig, index, member, vaultTransactionData, lookupTables)
        val account = SquadsAccounts.decode(SquadsPda.PROGRAM_ID, vaultTransactionData, "VaultTransaction") as VaultTransactionAccount
        val tables = lookupTables.associateBy { it.key }
        val ordered = account.message.addressTableLookups.map { tables.getValue(it.accountKey) } +
            lookupTables.filter { table -> account.message.addressTableLookups.none { it.accountKey == table.key } }
        return phoneTransaction(member, blockhash,
            ComputeBudget.instructions(computeUnits, heapBytes, microLamports) + prelude +
                listOf(VoteBuilder.approve(multisig, index, member, memo), execute), ordered)
    }

    fun config(multisig: String, index: String, member: String, blockhash: String, timeLockSeconds: Long,
               rentPayer: String? = null, remainingAccounts: List<AccountMeta> = emptyList(), memo: String? = null,
               computeUnits: Int? = null, microLamports: String? = null): UnsignedTransaction {
        require(timeLockSeconds == 0L) { "Approve and execute requires time lock 0" }
        return phoneTransaction(member, blockhash, ComputeBudget.instructions(computeUnits, microLamports = microLamports) +
            listOf(VoteBuilder.approve(multisig, index, member, memo),
                ConfigExecuteBuilder.instruction(multisig, index, member, rentPayer, remainingAccounts)))
    }
}
