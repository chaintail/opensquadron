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
    /** Account setup belongs to the payment, never to the unit for totals or balance checks. */
    fun unit(): TransferAsset = if (this is Token) copy(createRecipientAccount = false) else this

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
data class TransferLine(
    val recipient: String,
    val amountRaw: String,
    val createRecipientAccount: Boolean = false,
    /** Only permitted on a mixed website request when this line differs from the first asset. */
    val alternateAsset: TransferAsset? = null,
) {
    init {
        Base58.publicKey(recipient)
        require(recipient !in reserved && amountRaw != "0")
        u64(amountRaw)
        require(alternateAsset == alternateAsset?.unit())
    }

    fun destination(asset: TransferAsset): String = ((alternateAsset ?: asset) as? TransferAsset.Token)?.associatedAddress(recipient) ?: recipient
}

/** Snapshot all extra lines so editing a caller's list cannot change a pending review. */
class AdditionalPayments private constructor(
    lines: List<TransferLine>,
    val repeatedRequest: String?,
    val mixedRequest: String?,
) {
    constructor(lines: List<TransferLine>) : this(lines, null, null)

    val requestHash: String? = mixedRequest ?: repeatedRequest

    val lines: List<TransferLine> = Collections.unmodifiableList(lines.toList())
    init {
        require(this.lines.size in 1 until TransferProposal.MAX_RECIPIENTS)
        require(requestHash == null || requestHash.matches(Regex("[a-f0-9]{64}")))
        require((mixedRequest != null) == this.lines.any { it.alternateAsset != null })
    }
    override fun equals(other: Any?) = other is AdditionalPayments && lines == other.lines &&
        repeatedRequest == other.repeatedRequest && mixedRequest == other.mixedRequest
    override fun hashCode() = 31 * (31 * lines.hashCode() + repeatedRequest.hashCode()) + mixedRequest.hashCode()

    companion object {
        /** Preserve repeats from one exact imported request. Composed transfers stay unique. */
        fun importedRepeats(lines: List<TransferLine>, requestHash: String) = AdditionalPayments(lines, requestHash, null)
        fun importedMixed(lines: List<TransferLine>, requestHash: String, repeats: Boolean) =
            AdditionalPayments(lines, requestHash.takeIf { repeats }, requestHash)
    }
}

/**
 * One to four ordered transfers from one vault in one regular proposal. The original fields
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
    val payments: List<TransferLine> = Collections.unmodifiableList(
        listOf(TransferLine(recipient, amountRaw, (asset as? TransferAsset.Token)?.createRecipientAccount == true)) +
            additional?.lines.orEmpty(),
    )
    val assets: List<TransferAsset> = Collections.unmodifiableList(payments.map { it.alternateAsset ?: asset.unit() })
    val totals: Map<TransferAsset, BigInteger> = Collections.unmodifiableMap(
        payments.indices.groupBy { assets[it] }.mapValues { (_, indexes) ->
            indexes.sumOf { BigInteger(payments[it].amountRaw) }.also { require(it.bitLength() <= 64) }
        },
    )
    val mixed: Boolean get() = totals.size > 1
    val sources: Map<TransferAsset, String> = Collections.unmodifiableMap(totals.keys.associateWith {
        (it as? TransferAsset.Token)?.associatedAddress(vault) ?: vault
    })
    val source: String get() = sources.getValue(assets.first())
    val destinations: List<String> = Collections.unmodifiableList(payments.map { it.destination(asset) })
    val destination: String get() = destinations.first()
    /** Single-asset callers only. Adding token units to lamports would be misleading. */
    val totalRaw: String get() = totals.values.single().toString()

    init {
        val reservedAccounts = setOf(multisig, vault, transactionAddress, proposalAddress)
        val owners = payments.map { it.recipient }.toSet()
        require(creator !in reservedAccounts && owners.none { it in reservedAccounts })
        require((owners.size < payments.size) == (additional?.repeatedRequest != null))
        require(mixed == (additional?.mixedRequest != null))
        if (additional?.requestHash != null) require(memo == null)
        require(payments.none { it.alternateAsset == assets.first() })

        // Each mint has exactly one token program, precision and source. No SOL recipient,
        // mint, authority or other asset can double as an associated token account.
        val occupied = (reserved + reservedAccounts + creator + owners).toMutableSet()
        for (token in totals.keys.filterIsInstance<TransferAsset.Token>()) {
            require(occupied.add(token.mint) && occupied.add(sources.getValue(token)))
        }
        val targets = mutableMapOf<String, Pair<TransferAsset, String>>()
        payments.forEachIndexed { i, line ->
            val unit = assets[i]
            if (unit == TransferAsset.Sol) {
                require(!line.createRecipientAccount)
            } else {
                val key = destinations[i]
                val previous = targets.put(key, unit to line.recipient)
                if (previous == null) require(occupied.add(key))
                else require(previous == (unit to line.recipient) && !line.createRecipientAccount)
            }
        }
    }

    /** This list is for local decoding and unsigned simulation only. */
    fun innerInstructions(): List<TransactionInstruction> = buildList {
        payments.forEachIndexed { i, line ->
            when (val unit = assets[i]) {
                TransferAsset.Sol -> add(CreateBuilder.solTransfer(vault, line.recipient, line.amountRaw))
                is TransferAsset.Token -> {
                    if (line.createRecipientAccount) add(unit.createAssociated(vault, line.recipient))
                    add(CreateBuilder.splTransfer(vault, sources.getValue(unit), unit.mint, destinations[i],
                        line.amountRaw, unit.decimals, unit.program))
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
