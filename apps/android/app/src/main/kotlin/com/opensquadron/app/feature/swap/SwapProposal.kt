package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import java.math.BigInteger
import java.util.Base64
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.UnsignedTransaction

internal data class SwapReceipt(
    val multisig: String,
    val index: String,
    val creator: String,
    val vaultIndex: Int,
    val digest: String,
) {
    init {
        Base58.address(creator)
        Base58.address(multisig)
        require(index.matches(Regex("[1-9][0-9]{0,19}")) && BigInteger(index).bitLength() <= 64)
        require(vaultIndex in 0..255 && digest.matches(Regex("[a-f0-9]{64}")))
    }
    val transactionAddress = SquadsPda.transaction(multisig, index).pubkey
    val proposalAddress = SquadsPda.proposal(multisig, index).pubkey
    fun intent() = SignIntent(action = SignAction.V_vault_create, multisig = Address(multisig),
        transactionIndex = U64(index), vaultIndex = vaultIndex.toLong(), payloadHash = digest)
}

/** A locally assembled single-signature proposal. No wallet ever receives the vault simulation. */
internal interface VaultProposalPacket {
    val receipt: SwapReceipt
    fun transaction(hash: String): UnsignedTransaction
}

/** Freeze the reviewed compact message. The wallet never receives the inner swap for signing. */
internal class SwapProposal(
    val quote: SwapQuote,
    index: String,
    tables: List<AddressLookupTable>,
) : VaultProposalPacket {
    private val tables = tables.map { AddressLookupTable(it.key, it.addresses) }
    private val scope = quote.order.scope
    private val message = MessageCodec.compile(scope.vault, quote.instructions(), this.tables)
    private val compact = MessageCodec.compact(message)
    override val receipt = SwapReceipt(scope.multisig.value, index, scope.creator, scope.vaultIndex,
        TransferProposal.sha256Hex(compact))

    init {
        ensureTransfer(quote.tables == tables.map { it.key } && message.numSigners == 1 &&
            message.accountKeys.first() == scope.vault && message.addressTableLookups.size == tables.size, NO_ROUTE)
    }

    private fun reviewed() = quote.instructions().also {
        ensureTransfer(MessageCodec.compact(MessageCodec.compile(scope.vault, it, tables)).contentEquals(compact), NO_ROUTE)
    }

    fun compactMessage() = compact.copyOf()

    private fun packet(build: () -> UnsignedTransaction): UnsignedTransaction = try {
        build()
    } catch (failure: IllegalArgumentException) {
        if (failure.message?.contains("1232-byte packet limit") == true) {
            throw SendStop("The route is too large for a proposal. Choose a single venue.")
        }
        throw failure
    }

    /** Unsigned simulation only. Never passed to the wallet or broadcast gateway. */
    fun simulation(hash: String): UnsignedTransaction =
        packet { SolanaWire.v0(scope.creator, hash, reviewed(), tables) }.also {
            ensureTransfer(it.wire.size <= 1232 && it.requiredSigners == listOf(scope.creator, scope.vault),
                "The route is too large to simulate. Choose a single venue.")
        }

    override fun transaction(hash: String): UnsignedTransaction {
        val p = receipt
        val instructions = listOf(
            CreateBuilder.vaultTransactionCreate(p.multisig, p.index, p.creator, reviewed(), p.vaultIndex, tables),
            CreateBuilder.proposalCreate(p.multisig, p.index, p.creator),
        )
        return packet { SolanaWire.v0(p.creator, hash, instructions) }.also {
            ensureTransfer(it.wire.size <= 1232 && it.requiredSigners == listOf(p.creator),
                "This proposal is too large. Choose a single venue and try again.")
        }
    }
}

internal class SwapEnvelope(val plan: VaultProposalPacket, block: RecentHash) {
    val proposal = plan.receipt
    val blockhash = block.hash
    private val expires = block.expires

    fun prepared() = PreparedTx(
        txB64 = Base64.getEncoder().encodeToString(plan.transaction(blockhash).wire),
        purpose = PreparedTxPurpose.V_proposal_create, multisig = Address(proposal.multisig),
        transactionIndex = U64(proposal.index), feePayer = Address(proposal.creator),
        requiredSigners = listOf(Address(proposal.creator)),
        squadsInstructions = listOf("vault_transaction_create", "proposal_create"),
        preludePrograms = emptyList(), computeUnitLimit = 0, lastValidBlockHeight = expires,
    )

    fun checkedWire(candidate: PreparedTx, connectedKey: String, intent: SignIntent): ByteArray? {
        if (proposal.creator != connectedKey || intent != proposal.intent()) return null
        val expected = prepared()
        if (candidate != expected) return null
        return Base64.getDecoder().decode(expected.txB64)
    }
}
