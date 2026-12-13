package opensquadron.chaincore.tx.create

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Collections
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

/** The owner is explicit, and only the checked mint and token program can determine its ATA. */
data class TransferLine(val recipient: String, val amountRaw: String, val createRecipientAccount: Boolean = false) {
    init {
        Base58.publicKey(recipient)
        require(recipient !in reserved && amountRaw != "0")
        u64(amountRaw)
    }

    fun destination(asset: TransferAsset): String = (asset as? TransferAsset.Token)?.associatedAddress(recipient) ?: recipient
}

/** Snapshot all extra lines so editing a caller's list cannot change a pending review. */
class AdditionalPayments private constructor(lines: List<TransferLine>, val repeatedRequest: String?) {
    constructor(lines: List<TransferLine>) : this(lines, null)

    val lines: List<TransferLine> = Collections.unmodifiableList(lines.toList())
    init {
        require(this.lines.size in 1 until TransferProposal.MAX_RECIPIENTS)
        require(repeatedRequest == null || repeatedRequest.matches(Regex("[a-f0-9]{64}")))
    }
    override fun equals(other: Any?) = other is AdditionalPayments && lines == other.lines &&
        repeatedRequest == other.repeatedRequest
    override fun hashCode() = 31 * lines.hashCode() + repeatedRequest.hashCode()

    companion object {
        /** Preserve repeats from one exact imported request. Composed transfers stay unique. */
        fun importedRepeats(lines: List<TransferLine>, requestHash: String) = AdditionalPayments(lines, requestHash)
    }
}

/**
 * One to four transfers of one asset from one vault in one regular proposal. The original fields
 * describe the first line. No supplied instructions, token accounts, lookup tables, additional
 * signers, approval or execution can enter this path.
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
    val additional: AdditionalPayments? = null,
) {
    init {
        u64(index)
        require(index != "0" && vaultIndex in 0..255)
        listOf(multisig, creator).forEach {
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
    val payments: List<TransferLine> = Collections.unmodifiableList(
        listOf(TransferLine(recipient, amountRaw, (asset as? TransferAsset.Token)?.createRecipientAccount == true)) +
            additional?.lines.orEmpty(),
    )
    val destinations: List<String> = Collections.unmodifiableList(payments.map { it.destination(asset) })
    val destination: String get() = destinations.first()
    val totalRaw: String = payments.fold(BigInteger.ZERO) { sum, line -> sum + BigInteger(line.amountRaw) }.toString()

    init {
        u64(totalRaw)
        val reservedAccounts = setOf(multisig, vault, transactionAddress, proposalAddress)
        val owners = payments.map { it.recipient }.toSet()
        require(creator !in reservedAccounts && owners.none { it in reservedAccounts })
        val repeats = additional?.repeatedRequest != null
        require((owners.size < payments.size) == repeats)
        if (repeats) require(memo == null)
        if (asset is TransferAsset.Token) {
            val accounts = destinations.distinct() + source + asset.mint
            require(accounts.size == owners.size + 2 && accounts.distinct().size == accounts.size)
            // A canonical ATA may be created only at the first payment to its owner.
            require(payments.indices.all { !payments[it].createRecipientAccount ||
                destinations.indexOf(destinations[it]) == it })
            require(accounts.none { it in reserved || it in reservedAccounts || it == creator || it in owners })
        } else require(payments.none { it.createRecipientAccount })
    }

    /** This list is for local decoding and unsigned simulation only. */
    fun innerInstructions(): List<TransactionInstruction> = buildList {
        payments.forEachIndexed { i, line ->
            when (asset) {
                TransferAsset.Sol -> add(CreateBuilder.solTransfer(vault, line.recipient, line.amountRaw))
                is TransferAsset.Token -> {
                    if (line.createRecipientAccount) add(asset.createAssociated(vault, line.recipient))
                    add(CreateBuilder.splTransfer(vault, source, asset.mint, destinations[i], line.amountRaw, asset.decimals, asset.program))
                }
            }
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
        const val MAX_RECIPIENTS = 4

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
