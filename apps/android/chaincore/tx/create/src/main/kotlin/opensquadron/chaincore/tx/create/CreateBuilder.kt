package opensquadron.chaincore.tx.create

import java.math.BigInteger
import java.security.MessageDigest
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction
import opensquadron.chaincore.tx.wire.u64

/** Pure local proposal construction. Callers obtain the next index from verified multisig bytes.
 * An index collision requires re-reading and rebuilding; no index is incremented or cached here.
 */
object CreateBuilder {
    const val TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    const val TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"

    fun vaultTransactionCreate(multisig: String, index: String, creator: String,
                               instructions: List<TransactionInstruction>, vaultIndex: Int = 0,
                               lookupTables: List<AddressLookupTable> = emptyList(), ephemeralSigners: Int = 0,
                               rentPayer: String = creator, memo: String? = null): TransactionInstruction {
        require(vaultIndex in 0..255 && ephemeralSigners in 0..255) { "Invalid vault or ephemeral signer count" }
        val message = MessageCodec.compact(MessageCodec.compile(SquadsPda.vault(multisig, vaultIndex).pubkey,
            instructions, lookupTables))
        require(message.size <= 10128) { "Vault message exceeds the Squads buffer limit" }
        return instruction("vault_transaction_create", listOf(
            AccountMeta(multisig, isWritable = true),
            AccountMeta(SquadsPda.transaction(multisig, index).pubkey, isWritable = true),
            AccountMeta(creator, isSigner = true), AccountMeta(rentPayer, isSigner = true, isWritable = true),
            AccountMeta(SquadsPda.SYSTEM_PROGRAM),
        ), byteArrayOf(vaultIndex.toByte(), ephemeralSigners.toByte()) + le(message.size.toLong(), 4) + message + optionMemo(memo))
    }

    fun proposalCreate(multisig: String, index: String, creator: String,
                       rentPayer: String = creator, draft: Boolean = false): TransactionInstruction =
        instruction("proposal_create", listOf(AccountMeta(multisig),
            AccountMeta(SquadsPda.proposal(multisig, index).pubkey, isWritable = true),
            AccountMeta(creator, isSigner = true), AccountMeta(rentPayer, isSigner = true, isWritable = true),
            AccountMeta(SquadsPda.SYSTEM_PROGRAM)), u64(index) + byteArrayOf(if (draft) 1 else 0))

    fun solTransfer(vault: String, destination: String, lamports: String): TransactionInstruction =
        checkedInstruction(SquadsPda.SYSTEM_PROGRAM,
            listOf(AccountMeta(vault, true, true), AccountMeta(destination, isWritable = true)), le(2, 4) + u64(lamports))

    /** Destination and source are token accounts; mint/decimals come from verified mint bytes.
     * Token-2022 extensions needing extra accounts require a separate reviewed builder.
     */
    fun splTransfer(vault: String, sourceTokenAccount: String, mint: String, destinationTokenAccount: String,
                    amount: String, decimals: Int, tokenProgram: String = TOKEN_PROGRAM): TransactionInstruction {
        require(decimals in 0..255) { "Invalid token decimals" }
        require(tokenProgram == TOKEN_PROGRAM || tokenProgram == TOKEN_2022_PROGRAM) { "Unsupported token program" }
        return checkedInstruction(tokenProgram, listOf(AccountMeta(sourceTokenAccount, isWritable = true),
            AccountMeta(mint), AccountMeta(destinationTokenAccount, isWritable = true), AccountMeta(vault, isSigner = true)),
            byteArrayOf(12) + u64(amount) + byteArrayOf(decimals.toByte()))
    }

    /** Create and activate the proposal atomically. Oversized packets fail before opening a wallet. */
    fun transferProposal(multisig: String, index: String, creator: String, blockhash: String,
                         transfer: TransactionInstruction, vaultIndex: Int = 0, memo: String? = null,
                         computeUnits: Int? = null, microLamports: String? = null): UnsignedTransaction {
        val vault = SquadsPda.vault(multisig, vaultIndex).pubkey
        // This phone entry point accepts only the exact native transfer shapes above.
        val canonical = when (transfer.programId) {
            SquadsPda.SYSTEM_PROGRAM -> {
                require(transfer.accounts.size == 2 && transfer.data.size == 12) { "Expected a SOL transfer" }
                solTransfer(vault, transfer.accounts[1].pubkey, unsignedAmount(transfer.data.copyOfRange(4, 12)))
            }
            TOKEN_PROGRAM, TOKEN_2022_PROGRAM -> {
                require(transfer.accounts.size == 4 && transfer.data.size == 10) { "Expected a checked SPL transfer" }
                splTransfer(vault, transfer.accounts[0].pubkey, transfer.accounts[1].pubkey, transfer.accounts[2].pubkey,
                    unsignedAmount(transfer.data.copyOfRange(1, 9)), transfer.data[9].toInt() and 255, transfer.programId)
            }
            else -> throw IllegalArgumentException("Unsupported transfer program")
        }
        require(canonical.accounts == transfer.accounts && canonical.data.contentEquals(transfer.data)) { "Noncanonical transfer" }
        return phoneTransaction(creator, blockhash, ComputeBudget.instructions(computeUnits, microLamports = microLamports) +
            listOf(vaultTransactionCreate(multisig, index, creator, listOf(canonical), vaultIndex, memo = memo),
                proposalCreate(multisig, index, creator)))
    }

    fun multisigAddress(createKey: String): String = Pda.findProgramAddress(listOf(
        "multisig".toByteArray(), "multisig".toByteArray(), Base58.publicKey(createKey)), SquadsPda.PROGRAM_ID).first

    /** Treasury and creation fee must be read from verified ProgramConfig before signing.
     * The create key is public here; preserving its partial signature is a wallet integration gate.
     */
    fun multisigCreate(createKey: String, creator: String, treasury: String, threshold: Int,
                       members: List<MemberPermissions>, timeLockSeconds: Long, rentCollector: String? = null,
                       configAuthority: String? = null, memo: String? = null): TransactionInstruction {
        require(timeLockSeconds in 0..4294967295L) { "Invalid time lock" }
        require(members.isNotEmpty() && members.size <= 65535 && members.map { it.key }.distinct().size == members.size) {
            "Expected distinct members"
        }
        require(threshold in 1..65535 && threshold <= members.count { it.vote }) { "Invalid voting threshold" }
        val sorted = members.sortedWith { a, b ->
            java.util.Arrays.compareUnsigned(Base58.publicKey(a.key.value), Base58.publicKey(b.key.value))
        }
        val memberBytes = sorted.fold(byteArrayOf()) { bytes, member ->
            val mask = (if (member.initiate) 1 else 0) or (if (member.vote) 2 else 0) or (if (member.execute) 4 else 0)
            require(mask != 0) { "A member needs a permission" }
            bytes + Base58.publicKey(member.key.value) + byteArrayOf(mask.toByte())
        }
        val programConfig = Pda.findProgramAddress(listOf("multisig".toByteArray(), "program_config".toByteArray()),
            SquadsPda.PROGRAM_ID).first
        return instruction("multisig_create_v2", listOf(AccountMeta(programConfig), AccountMeta(treasury, isWritable = true),
            AccountMeta(multisigAddress(createKey), isWritable = true), AccountMeta(createKey, isSigner = true),
            AccountMeta(creator, true, true), AccountMeta(SquadsPda.SYSTEM_PROGRAM)),
            optionKey(configAuthority) + le(threshold.toLong(), 2) + le(sorted.size.toLong(), 4) + memberBytes +
                le(timeLockSeconds, 4) + optionKey(rentCollector) + optionMemo(memo))
    }

    fun multisigTransaction(createKey: String, creator: String, treasury: String, threshold: Int,
                            members: List<MemberPermissions>, timeLockSeconds: Long, blockhash: String,
                            rentCollector: String? = null, configAuthority: String? = null,
                            memo: String? = null): UnsignedTransaction = SolanaWire.v0(creator, blockhash,
        listOf(multisigCreate(createKey, creator, treasury, threshold, members, timeLockSeconds, rentCollector, configAuthority, memo)))
}

internal fun instruction(name: String, accounts: List<AccountMeta>, args: ByteArray = byteArrayOf()): TransactionInstruction =
    checkedInstruction(SquadsPda.PROGRAM_ID, accounts,
        MessageDigest.getInstance("SHA-256").digest("global:$name".toByteArray(Charsets.UTF_8)).copyOf(8) + args)

internal fun checkedInstruction(program: String, accounts: List<AccountMeta>, data: ByteArray): TransactionInstruction {
    Base58.publicKey(program); accounts.forEach { Base58.publicKey(it.pubkey) }
    return TransactionInstruction(program, accounts, data)
}

internal fun phoneTransaction(member: String, blockhash: String, instructions: List<TransactionInstruction>,
                              tables: List<AddressLookupTable> = emptyList()): UnsignedTransaction =
    SolanaWire.v0(member, blockhash, instructions, tables).also {
        require(it.requiredSigners == listOf(member)) { "Phone transaction requires an additional signer" }
    }

private fun unsignedAmount(bytes: ByteArray): String = BigInteger(1, bytes.reversedArray()).toString()
private fun optionKey(key: String?): ByteArray = if (key == null) byteArrayOf(0) else byteArrayOf(1) + Base58.publicKey(key)
private fun optionMemo(memo: String?): ByteArray {
    if (memo == null) return byteArrayOf(0)
    val bytes = memo.toByteArray(Charsets.UTF_8)
    require(bytes.size <= 1232) { "Memo exceeds the packet limit" }
    return byteArrayOf(1) + le(bytes.size.toLong(), 4) + bytes
}
