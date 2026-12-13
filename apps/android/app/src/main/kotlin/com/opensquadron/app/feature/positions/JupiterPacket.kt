package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.sign.LiveSignChainGateway
import com.opensquadron.app.feature.swap.SwapReceipt
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.VaultProposalPacket
import java.math.BigInteger.ZERO
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCollateral
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction

internal fun JupMarket.token() = TransferAsset.Token(mint, decimals, Programs.TOKEN, false)

/** The only accepted venue instructions are a collateralized SOL short or a full close.
 * Build locally from the frozen review and verify through the independent native decoder. */
internal class JupiterPacket(
    val scope: SwapScope, val plan: JupiterPlan, val index: String,
) : VaultProposalPacket {
    val contract = plan.contract
    val token = contract.backing.token()
    val vaultToken = token.associatedAddress(scope.vault)
    private val requestPda = contract.request(index, plan.opening)
    val request = requestPda.first
    val requestBump = requestPda.second
    val escrow = token.associatedAddress(request)
    private val system = jupAddress("perpetuals".toByteArray()).first
    private val event = jupAddress("__event_authority".toByteArray()).first

    private fun instruction(): TransactionInstruction {
        val addresses = listOf(scope.vault, vaultToken, system, JUP_POOL, contract.position, request, escrow,
            contract.market.custody, contract.backing.custody, token.mint, JupiterRequests.PROGRAM,
            Programs.TOKEN, Programs.ATA, Programs.SYSTEM, event, JupiterRequests.PROGRAM)
        val keys = addresses.mapIndexed { i, key ->
            AccountMeta(key, isSigner = i == 0, isWritable = i == 0 || i == 1 || i == 5 || i == 6 || (plan.opening && i == 4))
        }
        val data = if (plan.opening) {
            byteArrayOf(-72, 85, -57, 24, 105, -85, -100, 56) + plan.notional.u64le() + plan.margin.u64le() +
                byteArrayOf(2) + plan.limit.u64le() + byteArrayOf(0)
        } else {
            byteArrayOf(74, -58, -61, 86, -63, 99, 1, 79) + ZERO.u64le() + ZERO.u64le() +
                plan.limit.u64le() + byteArrayOf(0, 1, 1)
        }
        return TransactionInstruction(JupiterRequests.PROGRAM, keys, data + index.toBigInteger().u64le())
    }

    private fun compact() = MessageCodec.compact(MessageCodec.compile(scope.vault, listOf(instruction())))
    private val reviewed = compact()
    override val receipt = SwapReceipt(scope.multisig.value, index, scope.creator, scope.vaultIndex,
        TransferProposal.sha256Hex(reviewed))

    init {
        require(scope.vault == contract.vault && scope.creator != scope.vault)
        val decoded = StoredMessages.decompile(reviewed, encoding = StoredMessages.Encoding.COMPACT)
        val action = LiveSignChainGateway.defaultSigningDecoderRegistry().decodeAll(decoded).actions.single()
        val expected = if (plan.opening) DecodedActionPerpOpen(
            venue = VenueId.V_jupiter, market = contract.market.symbol, side = contract.side,
            sizeUsd = Exact(plan.notional.units()), limitPrice = Exact(plan.limit.units()),
            collateral = DecodedActionPerpOpenCollateral(AssetRef(AssetMint(token.mint), "USDC", 6), Exact(plan.margin.units())),
            account = Address(contract.position), settle = SettleMode.V_keeper,
        ) else DecodedActionPerpClose(
            venue = VenueId.V_jupiter, market = contract.market.symbol, side = contract.side,
            limitPrice = Exact(plan.limit.units()), account = Address(contract.position), settle = SettleMode.V_keeper,
        )
        ensureTransfer(decoded.size == 1 && action == expected, JUP_IDENTITY)
    }

    fun compactMessage() = reviewed.copyOf()
    private fun checked() = listOf(instruction()).also { ensureTransfer(compact().contentEquals(reviewed), JUP_CHANGED) }

    fun simulation(hash: String) = SolanaWire.v0(scope.creator, hash, checked()).also {
        ensureTransfer(it.requiredSigners == listOf(scope.creator, scope.vault) && it.wire.size <= 1232, JUP_CHANGED)
    }

    override fun transaction(hash: String): UnsignedTransaction {
        val p = receipt
        return SolanaWire.v0(p.creator, hash, listOf(
            CreateBuilder.vaultTransactionCreate(p.multisig, index, p.creator, checked(), p.vaultIndex),
            CreateBuilder.proposalCreate(p.multisig, index, p.creator),
        )).also { ensureTransfer(it.requiredSigners == listOf(p.creator) && it.wire.size <= 1232, JUP_CHANGED) }
    }
}
