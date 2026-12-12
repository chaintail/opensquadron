package opensquadron.chaincore.tx.create

import java.security.MessageDigest
import java.util.Base64
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction
import opensquadron.chaincore.tx.wire.u64

private const val ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
private val reserved = setOf(
    SquadsPda.SYSTEM_PROGRAM, SquadsPda.PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM,
    CreateBuilder.TOKEN_PROGRAM, CreateBuilder.TOKEN_2022_PROGRAM,
)

/** Values here must be established from the checked mint and destination, never from a symbol. */
sealed interface TransferAsset {
    data object Sol : TransferAsset

    data class Token(
        val mint: String,
        val decimals: Int,
        val program: String,
        val createRecipientAccount: Boolean,
    ) : TransferAsset {
        init {
            Base58.publicKey(mint)
            require(mint !in reserved && decimals in 0..255)
            require(program == CreateBuilder.TOKEN_PROGRAM || program == CreateBuilder.TOKEN_2022_PROGRAM)
        }

        fun associatedAddress(owner: String): String = Pda.findProgramAddress(
            listOf(Base58.publicKey(owner), Base58.publicKey(program), Base58.publicKey(mint)),
            ASSOCIATED_TOKEN_PROGRAM,
        ).first

        /** Idempotent ATA creation has exactly six accounts, no configurable rent recipient. */
        internal fun createAssociated(payer: String, owner: String): TransactionInstruction =
            checkedInstruction(ASSOCIATED_TOKEN_PROGRAM, listOf(
                AccountMeta(payer, isSigner = true, isWritable = true),
                AccountMeta(associatedAddress(owner), isWritable = true),
                AccountMeta(owner),
                AccountMeta(mint),
                AccountMeta(SquadsPda.SYSTEM_PROGRAM),
                AccountMeta(program),
            ), byteArrayOf(1))
    }
}

/**
 * An immutable description of the one transfer a person reviewed. No supplied instructions,
 * token accounts, lookup tables, additional signers, approval or execution can enter this path.
 * Callers must still check the roster, next index, chain state, fees and simulations at release.
 */
data class TransferProposal(
    val multisig: String,
    val index: String,
    val vaultIndex: Int,
    val creator: String,
    val recipient: String,
    val asset: TransferAsset,
    val amountRaw: String,
    val memo: String? = null,
) {
    init {
        u64(index)
        u64(amountRaw)
        require(index != "0" && amountRaw != "0" && vaultIndex in 0..255)
        listOf(multisig, creator, recipient).forEach {
            Base58.publicKey(it)
            require(it !in reserved)
        }
        if (memo != null) {
            val bytes = memo.toByteArray(Charsets.UTF_8)
            require(memo.isNotBlank() && memo == memo.trim() && bytes.size <= MAX_MEMO_BYTES)
            require(bytes.toString(Charsets.UTF_8) == memo && memo.none { it.isISOControl() || it.category == CharCategory.FORMAT })
        }
    }

    val vault: String = SquadsPda.vault(multisig, vaultIndex).pubkey
    val transactionAddress: String = SquadsPda.transaction(multisig, index).pubkey
    val proposalAddress: String = SquadsPda.proposal(multisig, index).pubkey
    val source: String = (asset as? TransferAsset.Token)?.associatedAddress(vault) ?: vault
    val destination: String = (asset as? TransferAsset.Token)?.associatedAddress(recipient) ?: recipient

    init {
        val reservedAccounts = setOf(multisig, vault, transactionAddress, proposalAddress)
        require(creator !in reservedAccounts && recipient !in reservedAccounts)
        if (asset is TransferAsset.Token) {
            require(setOf(source, destination, asset.mint).size == 3)
            require(listOf(source, destination, asset.mint).none { it in reservedAccounts || it == creator || it == recipient })
        }
    }

    /** This list is for local decoding and unsigned simulation only. */
    fun innerInstructions(): List<TransactionInstruction> = when (asset) {
        TransferAsset.Sol -> listOf(CreateBuilder.solTransfer(vault, recipient, amountRaw))
        is TransferAsset.Token -> buildList {
            if (asset.createRecipientAccount) add(asset.createAssociated(vault, recipient))
            add(CreateBuilder.splTransfer(vault, source, asset.mint, destination, amountRaw, asset.decimals, asset.program))
        }
    }

    fun compactMessage(): ByteArray = MessageCodec.compact(MessageCodec.compile(vault, innerInstructions()))

    fun intent(): SignIntent = SignIntent(
        action = SignAction.V_vault_create,
        multisig = Address(multisig),
        transactionIndex = U64(index),
        vaultIndex = vaultIndex.toLong(),
        payloadHash = sha256Hex(compactMessage()),
    )

    fun transaction(blockhash: String): UnsignedTransaction {
        val instructions = innerInstructions()
        if (instructions.size == 1) {
            return CreateBuilder.transferProposal(multisig, index, creator, blockhash, instructions.single(), vaultIndex, memo)
        }
        return phoneTransaction(creator, blockhash, listOf(
            CreateBuilder.vaultTransactionCreate(multisig, index, creator, instructions, vaultIndex, memo = memo),
            CreateBuilder.proposalCreate(multisig, index, creator),
        ))
    }

    companion object {
        const val MAX_MEMO_BYTES = 120

        fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
    }
}

/** Reconstruct the entire declaration and wire from local review data at the wallet boundary. */
data class TransferEnvelope(
    val proposal: TransferProposal,
    val blockhash: String,
    val lastValidBlockHeight: Long,
) {
    init {
        Base58.publicKey(blockhash)
        require(lastValidBlockHeight in 1..9_007_199_254_740_991L)
    }

    fun prepared(): PreparedTx = PreparedTx(
        txB64 = Base64.getEncoder().encodeToString(proposal.transaction(blockhash).wire),
        purpose = PreparedTxPurpose.V_proposal_create,
        multisig = Address(proposal.multisig),
        transactionIndex = U64(proposal.index),
        feePayer = Address(proposal.creator),
        requiredSigners = listOf(Address(proposal.creator)),
        squadsInstructions = listOf("vault_transaction_create", "proposal_create"),
        preludePrograms = emptyList(),
        computeUnitLimit = 0,
        lastValidBlockHeight = lastValidBlockHeight,
    )

    fun checkedWire(candidate: PreparedTx, connectedKey: String, intent: SignIntent): ByteArray? {
        if (connectedKey != proposal.creator || intent != proposal.intent()) return null
        val expected = prepared()
        if (candidate != expected) return null
        return Base64.getDecoder().decode(expected.txB64)
    }
}
