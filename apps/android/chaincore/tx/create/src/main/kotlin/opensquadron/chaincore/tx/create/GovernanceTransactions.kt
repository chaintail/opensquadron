package opensquadron.chaincore.tx.create

import java.io.ByteArrayOutputStream
import java.util.Base64
import java.util.Collections
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.MemberPermissions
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

/** Public seeds only. Both the address and bump are checked against stored accounts. */
object GovernancePda {
    private val prefix = "multisig".toByteArray()
    private fun find(vararg seeds: ByteArray): SquadsPda.Address {
        val (key, bump) = Pda.findProgramAddress(listOf(prefix, *seeds), SquadsPda.PROGRAM_ID)
        return SquadsPda.Address(key, bump)
    }

    fun multisig(createKey: String) = find(prefix, Base58.publicKey(createKey))
    val programConfig = find("program_config".toByteArray())
    fun spendingLimit(multisig: String, createKey: String) = find(
        Base58.publicKey(multisig), "spending_limit".toByteArray(), Base58.publicKey(createKey),
    )
}

private fun <T> frozen(input: List<T>): List<T> = Collections.unmodifiableList(ArrayList(input))

internal fun List<MemberPermissions>.canonicalOrder(): List<MemberPermissions> = sortedWith { a, b ->
    val x = Base58.publicKey(a.key.value)
    val y = Base58.publicKey(b.key.value)
    var difference = 0
    for (i in x.indices) {
        difference = (x[i].toInt() and 255) - (y[i].toInt() and 255)
        if (difference != 0) break
    }
    difference
}

/** Borsh representation of the complete action vector shown at confirmation, including cleanup. */
object ConfigBuilder {
    const val MAX_LOCK_SECONDS = 7_776_000L

    fun payload(actions: List<StoredConfigAction>): ByteArray {
        require(actions.size in 1..64)
        val bytes = ByteArrayOutputStream()
        fun keys(values: List<String>) {
            require(values.size <= 32 && values.size == values.distinct().size)
            bytes.write(le(values.size.toLong(), 4))
            values.forEach { bytes.write(Base58.publicKey(it)) }
        }
        bytes.write(le(actions.size.toLong(), 4))
        for (action in actions) {
            when (action) {
                is StoredConfigAction.AddMember -> {
                    val mask = action.newMember.permissions.mask
                    require(mask in 1..7)
                    bytes.write(0)
                    bytes.write(Base58.publicKey(action.newMember.key))
                    bytes.write(mask)
                }
                is StoredConfigAction.RemoveMember -> {
                    bytes.write(1)
                    bytes.write(Base58.publicKey(action.oldMember))
                }
                is StoredConfigAction.ChangeThreshold -> {
                    require(action.newThreshold in 1..65535)
                    bytes.write(2)
                    bytes.write(le(action.newThreshold.toLong(), 2))
                }
                is StoredConfigAction.SetTimeLock -> {
                    require(action.newTimeLock in 0..MAX_LOCK_SECONDS)
                    bytes.write(3)
                    bytes.write(le(action.newTimeLock, 4))
                }
                is StoredConfigAction.AddSpendingLimit -> {
                    require(action.vaultIndex in 0..255 && action.period in 0..3)
                    require(action.amount != "0" && action.members.isNotEmpty())
                    bytes.write(4)
                    bytes.write(Base58.publicKey(action.createKey))
                    bytes.write(action.vaultIndex)
                    bytes.write(Base58.publicKey(action.mint))
                    bytes.write(u64(action.amount))
                    bytes.write(action.period)
                    keys(action.members)
                    keys(action.destinations)
                }
                is StoredConfigAction.RemoveSpendingLimit -> {
                    bytes.write(5)
                    bytes.write(Base58.publicKey(action.spendingLimit))
                }
                is StoredConfigAction.SetRentCollector -> {
                    bytes.write(6)
                    bytes.write(optionKey(action.newRentCollector))
                }
            }
            require(bytes.size() <= 1232) { "The complete change cannot fit one transaction" }
        }
        return bytes.toByteArray()
    }

    internal fun configTransactionCreate(
        multisig: String,
        index: String,
        creator: String,
        actions: List<StoredConfigAction>,
        rentPayer: String = creator,
        memo: String? = null,
    ): TransactionInstruction = instruction("config_transaction_create", listOf(
        AccountMeta(multisig, isWritable = true),
        AccountMeta(SquadsPda.transaction(multisig, index).pubkey, isWritable = true),
        AccountMeta(creator, isSigner = true),
        AccountMeta(rentPayer, isSigner = true, isWritable = true),
        AccountMeta(SquadsPda.SYSTEM_PROGRAM),
    ), payload(actions) + optionMemo(memo))
}

sealed interface GovernanceTransaction {
    val creator: String
    val multisig: String
    val index: String?
    fun intent(): SignIntent
    fun transaction(blockhash: String): UnsignedTransaction
}

/** Proposal creation never includes a vote or execution. The creator is also the rent payer. */
class ConfigProposal(
    override val multisig: String,
    override val index: String,
    override val creator: String,
    actions: List<StoredConfigAction>,
) : GovernanceTransaction {
    val actions = frozen(actions.map {
        if (it is StoredConfigAction.AddSpendingLimit) it.copy(members = frozen(it.members), destinations = frozen(it.destinations))
        else it
    })
    val transactionAddress = SquadsPda.transaction(multisig, index).pubkey
    val proposalAddress = SquadsPda.proposal(multisig, index).pubkey
    init {
        require(index != "0" && creator !in setOf(multisig, proposalAddress, transactionAddress, SquadsPda.SYSTEM_PROGRAM))
        Base58.publicKey(creator)
        ConfigBuilder.payload(this.actions)
    }
    override fun intent() = SignIntent(SignAction.V_config_create, Address(multisig), null, U64(index),
        TransferProposal.sha256Hex(ConfigBuilder.payload(actions)))

    override fun transaction(blockhash: String) = phoneTransaction(creator, blockhash, listOf(
        ConfigBuilder.configTransactionCreate(multisig, index, creator, actions),
        CreateBuilder.proposalCreate(multisig, index, creator),
    ))
}

/** A new autonomous squadron. Only a public creation key is needed to preview its address. */
class SquadronCreation(
    override val creator: String,
    val createKey: String,
    val treasury: String,
    members: List<MemberPermissions>,
    val threshold: Int,
    val timeLockSeconds: Long,
    val collectToVault: Boolean,
) : GovernanceTransaction {
    override val index: String? = null
    override val multisig = GovernancePda.multisig(createKey).pubkey
    val vault = SquadsPda.vault(multisig, 0).pubkey
    val rentCollector = vault.takeIf { collectToVault }
    val members = frozen(members.canonicalOrder())

    init {
        val reserved = setOf(createKey, treasury, GovernancePda.programConfig.pubkey, SquadsPda.PROGRAM_ID,
            SquadsPda.SYSTEM_PROGRAM, multisig, vault)
        require(reserved.size == 7 && creator !in reserved)
        listOf(creator, treasury).forEach { Base58.publicKey(it) }
        require(members.size in 1..16 && members.map { it.key }.distinct().size == members.size)
        require(members.any { it.key.value == creator } && members.all { it.key.value !in reserved })
        require(members.all { it.initiate || it.vote || it.execute } && members.any { it.initiate } && members.any { it.execute })
        require(threshold in 1..members.count { it.vote } && timeLockSeconds in 0..ConfigBuilder.MAX_LOCK_SECONDS)
    }

    /** Encode what the user saw separately from the transaction. Exclude the absent memo. */
    fun shownPayload(): ByteArray {
        val encoded = ByteArrayOutputStream()
        encoded.write(0)
        encoded.write(le(threshold.toLong(), 2))
        encoded.write(le(members.size.toLong(), 4))
        for (entry in members) {
            encoded.write(Base58.publicKey(entry.key.value))
            encoded.write((if (entry.initiate) 1 else 0) or (if (entry.vote) 2 else 0) or (if (entry.execute) 4 else 0))
        }
        encoded.write(le(timeLockSeconds, 4))
        encoded.write(optionKey(rentCollector))
        return encoded.toByteArray()
    }

    override fun intent() = SignIntent(SignAction.V_squadron_create, Address(multisig), null, null,
        TransferProposal.sha256Hex(shownPayload()))

    override fun transaction(blockhash: String) = CreateBuilder.multisigTransaction(
        createKey, creator, treasury, threshold, members, timeLockSeconds, blockhash, rentCollector,
    ).also { require(it.requiredSigners == listOf(creator, createKey)) }
}

/**
 * The first signature slot belongs to the connected wallet. Creation requires one locally
 * verified detached signature in slot two. The wallet must preserve it byte-for-byte.
 */
class GovernanceEnvelope(
    val order: GovernanceTransaction,
    val blockhash: String,
    val lastValidHeight: Long,
    createSignature: ByteArray? = null,
) {
    private val partial = createSignature?.copyOf()
    init {
        require(lastValidHeight in 1..9_007_199_254_740_991L)
        if (order is SquadronCreation) require(partial != null && partial.size == 64 && partial.any { it.toInt() != 0 })
        else require(partial == null)
    }

    fun wire(): ByteArray {
        val tx = order.transaction(blockhash)
        return tx.wire.also { bytes ->
            require(bytes.first().toInt() == tx.requiredSigners.size)
            if (partial != null) partial.copyInto(bytes, 65)
        }
    }

    fun prepared(): PreparedTx {
        val creating = order is SquadronCreation
        return PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(wire()),
            purpose = if (creating) PreparedTxPurpose.V_squadron_create else PreparedTxPurpose.V_proposal_create,
            multisig = Address(order.multisig),
            transactionIndex = order.index?.let(::U64),
            feePayer = Address(order.creator),
            requiredSigners = order.transaction(blockhash).requiredSigners.map(::Address),
            squadsInstructions = if (creating) listOf("multisig_create_v2") else listOf("config_transaction_create", "proposal_create"),
            preludePrograms = emptyList(),
            computeUnitLimit = 0,
            lastValidBlockHeight = lastValidHeight,
        )
    }

    fun checkedWire(candidate: PreparedTx, connectedKey: String, intent: SignIntent): ByteArray? {
        if (order.creator != connectedKey || order.intent() != intent || prepared() != candidate) return null
        return wire()
    }
}
