package opensquadron.chaincore.tx.execute

import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.BorshReader
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction
import opensquadron.chaincore.tx.wire.u64

/**
 * Pure local builder. Account bytes and lookup addresses must already have passed the
 * two-endpoint signing read and owner checks. No RPC, server transaction or cache is consulted.
 * Approval, time-lock and execute-simulation gates remain the signing flow's responsibility.
 */
object ExecuteBuilder {
    private data class Lookup(val key: String, val writable: List<Int>, val readonly: List<Int>)
    private data class InnerInstruction(val program: Int, val accounts: List<Int>)

    fun instruction(multisig: String, index: String, member: String, vaultTransactionData: ByteArray,
                    lookupTables: List<AddressLookupTable> = emptyList()): TransactionInstruction =
        build(multisig, index, member, vaultTransactionData, lookupTables).first

    private fun build(multisig: String, index: String, member: String, vaultTransactionData: ByteArray,
                      lookupTables: List<AddressLookupTable>): Pair<TransactionInstruction, List<AddressLookupTable>> {
        Base58.publicKey(member)
        val transaction = SquadsPda.transaction(multisig, index)
        val proposal = SquadsPda.proposal(multisig, index)
        val reader = BorshReader(vaultTransactionData.copyOf())
        require(reader.read(8).contentEquals(byteArrayOf(168.toByte(), 250.toByte(), 162.toByte(), 100, 81, 14, 162.toByte(), 207.toByte()))) {
            "Expected a VaultTransaction account"
        }
        require(reader.key() == multisig) { "VaultTransaction multisig mismatch" }
        reader.key() // creator; not an execute signer
        require(reader.read(8).contentEquals(u64(index))) { "VaultTransaction index mismatch" }
        require(reader.byte() == transaction.bump) { "VaultTransaction bump mismatch" }
        val vault = SquadsPda.vault(multisig, reader.byte())
        require(reader.byte() == vault.bump) { "Vault bump mismatch" }
        val ephemeral = List(reader.count(256)) { signerIndex ->
            val pda = SquadsPda.ephemeral(transaction.pubkey, signerIndex)
            require(reader.byte() == pda.bump) { "Ephemeral signer bump mismatch" }
            pda.pubkey
        }.toSet()
        val numSigners = reader.byte()
        val writableSigners = reader.byte()
        val writableNonSigners = reader.byte()
        val static = List(reader.count(256, 32)) { reader.key() }
        require(numSigners <= static.size && writableSigners <= numSigners && writableNonSigners <= static.size - numSigners) {
            "Invalid stored message header"
        }
        require(static.distinct().size == static.size) { "Duplicate stored account keys" }
        val inner = List(reader.count(65535, 9)) {
            val program = reader.byte()
            val accounts = List(reader.count(256)) { reader.byte() }
            reader.read(reader.count(65535)) // data is already decoded by the signing flow
            InnerInstruction(program, accounts)
        }
        val lookups = List(reader.count(256, 40)) {
            Lookup(reader.key(), List(reader.count(256)) { reader.byte() }, List(reader.count(256)) { reader.byte() })
        }
        require(reader.remaining == 0) { "Unexpected bytes after VaultTransaction" }
        require(lookups.map { it.key }.distinct().size == lookups.size) { "Duplicate stored lookup tables" }
        require(lookupTables.map { it.key }.distinct().size == lookupTables.size) { "Duplicate supplied lookup tables" }
        val tables = lookupTables.associateBy { it.key }
        // The Squads execute instruction uses per-table W/R order. The outer v0 message
        // separately uses all tables' writable keys followed by all tables' readonly keys.
        val remaining = lookups.map { AccountMeta(it.key) }.toMutableList()
        static.forEachIndexed { position, key ->
            val writable = if (position < numSigners) position < writableSigners
                else position - numSigners < writableNonSigners
            remaining.add(AccountMeta(key, position < numSigners && key != vault.pubkey && key !in ephemeral, writable))
        }
        for (lookup in lookups) {
            val table = requireNotNull(tables[lookup.key]) { "Missing lookup table ${lookup.key}" }
            fun add(indexes: List<Int>, writable: Boolean) {
                for (tableIndex in indexes) {
                    require(tableIndex < table.addresses.size) { "Lookup table index out of range" }
                    remaining.add(AccountMeta(table.addresses[tableIndex], isWritable = writable))
                }
            }
            add(lookup.writable, true)
            add(lookup.readonly, false)
        }
        val totalAccounts = static.size + lookups.sumOf { it.writable.size + it.readonly.size }
        require(totalAccounts <= 256) { "Stored message references more than 256 accounts" }
        require(inner.all { it.program < totalAccounts && it.accounts.all { account -> account < totalAccounts } }) {
            "Stored instruction account index out of range"
        }
        require(remaining.none { it.pubkey == proposal.pubkey && it.isWritable }) { "Proposal cannot be writable in the inner message" }
        val instruction = TransactionInstruction(SquadsPda.PROGRAM_ID, listOf(
            AccountMeta(multisig), AccountMeta(proposal.pubkey, isWritable = true),
            AccountMeta(transaction.pubkey), AccountMeta(member, isSigner = true),
        ) + remaining, byteArrayOf(194.toByte(), 8, 161.toByte(), 87, 153.toByte(), 164.toByte(), 25, 171.toByte()))
        val orderedTables = lookups.map { tables.getValue(it.key) } + lookupTables.filter { table -> lookups.none { it.key == table.key } }
        return instruction to orderedTables
    }

    fun transaction(multisig: String, index: String, member: String, blockhash: String,
                    vaultTransactionData: ByteArray, lookupTables: List<AddressLookupTable> = emptyList(),
                    computeUnits: Int? = null, heapBytes: Int? = null, microLamports: String? = null,
                    prelude: List<TransactionInstruction> = emptyList()): UnsignedTransaction {
        require(prelude.none { it.programId == SquadsPda.PROGRAM_ID || it.programId == ComputeBudget.PROGRAM_ID }) {
            "The venue prelude cannot add Squads or compute-budget instructions"
        }
        val (execute, orderedTables) = build(multisig, index, member, vaultTransactionData, lookupTables)
        val result = SolanaWire.v0(member, blockhash,
            ComputeBudget.instructions(computeUnits, heapBytes, microLamports) + prelude + execute, orderedTables)
        require(result.requiredSigners == listOf(member)) { "Phone execute requires an additional external signer" }
        return result
    }
}
