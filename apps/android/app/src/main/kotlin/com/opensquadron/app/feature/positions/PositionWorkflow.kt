package com.opensquadron.app.feature.positions

import android.content.Context
import android.os.SystemClock
import com.opensquadron.app.feature.members.CONFIG_PENDING
import com.opensquadron.app.feature.members.DeviceGovernanceJournal
import com.opensquadron.app.feature.members.JournalKey
import com.opensquadron.app.feature.members.SEND_PENDING
import com.opensquadron.app.feature.send.DeviceTransferJournal
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.ProposalCost
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.TransferSubmitter
import com.opensquadron.app.feature.send.checkMint
import com.opensquadron.app.feature.send.checkedToken
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.sign.LiveSignChainGateway
import com.opensquadron.app.feature.swap.DeviceSwapJournal
import com.opensquadron.app.feature.swap.DeviceSwapWallet
import com.opensquadron.app.feature.swap.POSITION_PENDING
import com.opensquadron.app.feature.swap.PendingSwap
import com.opensquadron.app.feature.swap.SWAP_PENDING
import com.opensquadron.app.feature.swap.SwapEnvelope
import com.opensquadron.app.feature.swap.SwapJournal
import com.opensquadron.app.feature.swap.SwapResult
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.SwapWallet
import com.opensquadron.app.feature.swap.VaultSubmission
import com.opensquadron.app.feature.swap.nativeAccount
import java.math.BigInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Sig

internal const val VENUE_CHANGED = "The wallet, vault or providers changed. Reopen Positions to review again."

internal class PositionReview(
    val packet: JupiterPacket, val snapshot: JupiterSnapshot, val block: RecentHash,
    val cost: ProposalCost, val started: Long, val observed: Long, val source: JupiterSnapshot,
) {
    val envelope = SwapEnvelope(packet, block)
    val plan = packet.plan
    val ttl = if (plan.opening) 60_000L else 90_000L
    fun current(elapsed: Long, wall: Long) = elapsed - started in 0 until ttl && wall - observed in 0 until ttl
}

internal class PositionWorkflow(
    val scope: SwapScope,
    private val rpc: TransferRpc,
    private val index: PositionIndex,
    wallet: SwapWallet,
    submitter: TransferSubmitter,
    private val journal: SwapJournal,
    private val active: (SwapScope) -> Boolean,
    private val otherProposal: (String) -> String? = { null },
    private val wall: () -> Long = System::currentTimeMillis,
    private val elapsed: () -> Long = SystemClock::elapsedRealtime,
) {
    companion object {
        fun live(context: Context, scope: SwapScope, active: (SwapScope) -> Boolean): PositionWorkflow {
            val app = context.applicationContext
            val pair = scope.endpoints
            val gateway = LiveSignChainGateway(pair.primary, pair.secondary)
            val submitter = object : TransferSubmitter {
                override suspend fun sendSigned(bytes: ByteArray) = gateway.sendSignedTransaction(bytes)
                override suspend fun status(signature: Sig, expires: Long) = gateway.checkSignatureStatus(signature, expires)
            }
            val config = DeviceGovernanceJournal(app)
            val transfers = DeviceTransferJournal(app)
            val swaps = DeviceSwapJournal(app)
            return PositionWorkflow(scope, DualTransferRpc(pair), DevicePositionIndex(scope), DeviceSwapWallet(app),
                submitter, DeviceSwapJournal(app, positions = true), active,
                otherProposal = { multisig ->
                    when {
                        config.load(JournalKey.Config(multisig)) != null -> CONFIG_PENDING
                        transfers.load(multisig) != null -> SEND_PENDING
                        swaps.load(multisig) != null -> SWAP_PENDING
                        else -> null
                    }
                })
        }
    }

    private val release = VaultSubmission(scope, rpc, wallet, submitter, journal, active, ::available)

    private suspend fun available(multisig: String) = withContext(Dispatchers.IO) {
        ensureTransfer(scope.multisig.value == multisig && journal.load(multisig) == null, POSITION_PENDING)
        otherProposal(multisig)?.let { throw SendStop(it) }
        Unit
    }

    fun now() = wall()
    fun remaining(review: PositionReview, time: Long = wall()): Long {
        val counting = elapsed()
        if (!review.current(counting, time)) return 0
        val age = maxOf(counting - review.started, time - review.observed)
        return (review.ttl - age + 999L) / 1_000L
    }

    private fun inScope() = scope.endpoints == rpc.pair && active(scope)
    suspend fun pending() = release.pending()
    fun owns(attempt: PendingSwap) = release.owns(attempt)
    suspend fun reconcile(attempt: PendingSwap) = release.reconcile(attempt)

    suspend fun snapshot(): JupiterSnapshot = withContext(Dispatchers.Default) {
        ensureTransfer(inScope(), VENUE_CHANGED)
        val result = rpc.jupiterSnapshot(scope, 0, wall)
        ensureTransfer(inScope(), VENUE_CHANGED)
        result
    }

    suspend fun conflict(snapshot: JupiterSnapshot, contract: JupContract): PositionConflict? {
        ensureTransfer(inScope() && snapshot.scope == scope && contract.vault == scope.vault, VENUE_CHANGED)
        return withContext(Dispatchers.Default) { index.findConflict(rpc, snapshot, contract) }
    }

    private fun requirePlan(state: JupiterSnapshot, plan: JupiterPlan) {
        ensureTransfer(state.scope == scope && inScope(), VENUE_CHANGED)
        ensureTransfer(state.mayPropose, NO_PROPOSER)
        val canonical = plan.hedge?.let { state.hedge(it, plan.slip, state.observedAt) }
            ?: state.close(plan.contract, plan.slip, state.observedAt)
        ensureTransfer(plan == canonical, JUP_CHANGED)
    }

    private suspend fun verify(
        packet: JupiterPacket, previous: JupiterSnapshot, minSlot: Long,
    ): JupiterSnapshot {
        ensureTransfer(inScope() && packet.scope == scope && previous.scope == scope, VENUE_CHANGED)
        val p = packet.receipt
        val plan = packet.plan
        val contract = packet.contract
        val extra = listOf(packet.request, packet.escrow, packet.vaultToken, packet.token.mint,
            p.proposalAddress, p.transactionAddress)
        val fresh = rpc.jupiterSnapshot(scope, minSlot, wall, extra)
        ensureTransfer(fresh.mayPropose && p.creator == scope.creator, NO_PROPOSER)
        ensureTransfer(fresh.roster == previous.roster && fresh.next == packet.index &&
            fresh.book.requestLife == previous.book.requestLife, JUP_CHANGED)
        val bank = fresh.pinned
        ensureTransfer(bank[packet.request] == null && bank[packet.escrow] == null &&
            bank[p.proposalAddress] == null && bank[p.transactionAddress] == null, JUP_CHANGED)
        ensureTransfer(bank[scope.creator].nativeAccount(), "The connected member wallet needs SOL for fees and rent.")
        ensureTransfer(bank[scope.vault].nativeAccount(), "The vault needs SOL for the venue’s request accounts.")
        checkMint(bank[packet.token.mint], packet.token)
        val available = bank[packet.vaultToken]?.let { checkedToken(it, packet.token, scope.vault) } ?: BigInteger.ZERO
        if (plan.opening) ensureTransfer(available >= plan.margin, USDC_LIMIT)
        if (plan.opening) ensureTransfer(previous.positions == fresh.positions, JUP_CHANGED)
        val stable = listOf(scope.vault, scope.creator, p.multisig, packet.vaultToken, contract.position)
        for (key in stable) {
            if (key in previous.pinned.entries) {
                ensureTransfer(previous.pinned[key]?.copy(slot = 0) == bank[key]?.copy(slot = 0), JUP_CHANGED)
            }
        }
        for (symbol in listOf(contract.market, contract.backing)) {
            ensureTransfer(fresh.book[symbol].oracle == previous.book[symbol].oracle, JUP_CHANGED)
        }
        val latest = plan.hedge?.let { fresh.hedge(it, plan.slip, fresh.observedAt, plan) }
            ?: fresh.close(contract, plan.slip, fresh.observedAt)
        plan.checkCurrent(latest)
        val rebuilt = JupiterPacket(scope, plan, fresh.next)
        ensureTransfer(rebuilt.receipt == p && rebuilt.compactMessage().contentEquals(packet.compactMessage()), JUP_CHANGED)
        conflict(fresh, contract)?.let { throw SendStop(it.detail) }
        fresh.book.requireFresh(contract, wall())
        ensureTransfer(inScope(), VENUE_CHANGED)
        return fresh
    }

    suspend fun preview(snapshot: JupiterSnapshot, plan: JupiterPlan): PositionReview = withContext(Dispatchers.Default) {
        val start = elapsed()
        val observed = wall()
        available(scope.multisig.value)
        requirePlan(snapshot, plan)
        snapshot.book.requireFresh(plan.contract, wall())
        val packet = JupiterPacket(scope, plan, snapshot.next)
        val fresh = verify(packet, snapshot, snapshot.pinned.slot)
        val block = rpc.freshHash(fresh.pinned.slot)
        val cost = rpc.jupiterCost(packet, fresh, block)
        rpc.checkHash(block, fresh.pinned.slot)
        val current = verify(packet, fresh, maxOf(block.slot, fresh.pinned.slot))
        available(scope.multisig.value)
        PositionReview(packet, current, block, cost, start, observed, snapshot).also {
            ensureTransfer(it.current(elapsed(), wall()), MARK_STALE)
        }
    }

    suspend fun submit(review: PositionReview, progress: (String) -> Unit = {}): SwapResult {
        fun current() = inScope() && review.current(elapsed(), wall())
        return release.submit(review.envelope, review.block, review.snapshot.pinned.slot, MARK_STALE, progress,
            ::current) { _, slot ->
            withContext(Dispatchers.Default) {
                ensureTransfer(current(), MARK_STALE)
                requirePlan(review.source, review.plan)
                ensureTransfer(review.source.next == review.packet.index &&
                    review.source.pinned.slot <= review.snapshot.pinned.slot, JUP_CHANGED)
                val state = verify(review.packet, review.snapshot, slot)
                ensureTransfer(rpc.jupiterCost(review.packet, state, review.block) == review.cost, JUP_CHANGED)
                rpc.checkHash(review.block, state.pinned.slot)
                state.book.requireFresh(review.packet.contract, wall())
                ensureTransfer(current(), MARK_STALE)
                state.pinned.slot
            }
        }
    }
}
