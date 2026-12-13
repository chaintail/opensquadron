package com.opensquadron.app.feature.members

import android.content.Context
import android.os.SystemClock
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.squadrons.SquadronDirectory
import com.opensquadron.app.feature.swap.DeviceSwapJournal
import com.opensquadron.app.feature.swap.POSITION_PENDING
import com.opensquadron.app.feature.swap.SWAP_PENDING
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.DeviceTransferJournal
import com.opensquadron.app.feature.send.EXPIRED
import com.opensquadron.app.feature.send.MAX_QUOTE_AGE_MS
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferSubmitter
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.sign.LiveSignChainGateway
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.wallet.SignOutcome
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.tx.create.GovernanceTransaction
import opensquadron.chaincore.tx.create.SquadronCreation

internal const val CONFIG_PENDING = "A settings proposal needs a status check. Open Members before making another proposal."
internal const val SEND_PENDING = "A transfer proposal needs a status check. Open Send before making another proposal."
internal const val RECEIPT_OWNER = "Connect the wallet that started this request to check its status."
internal const val IN_PROGRESS = "Another request for this squadron is already open."

/** Atomic reservation across native transfers, browser reviews, member changes and limits. */
internal object ProposalReservations {
    private val keys = mutableSetOf<String>()
    fun take(key: String) = synchronized(keys) { keys.add(key) }
    fun release(key: String) { synchronized(keys) { keys.remove(key) } }
}

internal val GovernanceTransaction.key: JournalKey get() = if (this is SquadronCreation)
    JournalKey.Creation(creator) else JournalKey.Config(multisig)

internal data class GovernanceReview(
    val state: GovernanceState,
    val block: RecentHash,
    val cost: GovernanceCost,
    val reviewedAt: Long,
) {
    fun current(now: Long): Boolean = now - reviewedAt in 0 until MAX_QUOTE_AGE_MS
}

internal sealed interface GovernanceResult {
    data class Confirmed(val attempt: GovernanceAttempt, val slot: Long, val signatureVerified: Boolean) : GovernanceResult
    data class Pending(val attempt: GovernanceAttempt) : GovernanceResult
    data class Stopped(val reason: String) : GovernanceResult
}

internal class GovernanceWorkflow(
    val rpc: GovernanceRpc,
    private val wallet: GovernanceWallet,
    private val submitter: TransferSubmitter,
    private val journal: GovernanceJournal,
    private val active: (GovernanceTransaction) -> Boolean,
    private val pendingSend: (String) -> Boolean = { false },
    private val now: () -> Long = SystemClock::elapsedRealtime,
    private val pendingSwap: (String) -> Boolean = { false },
    private val pendingPosition: (String) -> Boolean = { false },
    private val ownsReceipt: (GovernanceAttempt) -> Boolean = { true },
) {
    companion object {
        fun live(context: Context, rpc: GovernanceRpc, active: (GovernanceTransaction) -> Boolean): GovernanceWorkflow {
            val app = context.applicationContext
            val network = LiveSignChainGateway(rpc.pair.primary, rpc.pair.secondary)
            val gateway = object : TransferSubmitter {
                override suspend fun sendSigned(bytes: ByteArray) = network.sendSignedTransaction(bytes)
                override suspend fun status(signature: Sig, expires: Long) = network.checkSignatureStatus(signature, expires)
            }
            val transfers = DeviceTransferJournal(app)
            val swaps = DeviceSwapJournal(app)
            val positions = DeviceSwapJournal(app, positions = true)
            val directory = SquadronDirectory(app)
            return GovernanceWorkflow(rpc, DeviceGovernanceWallet(app), gateway, DeviceGovernanceJournal(app), active,
                { transfers.load(it) != null }, pendingSwap = { swaps.load(it) != null },
                pendingPosition = { positions.load(it) != null },
                ownsReceipt = { attempt ->
                    val current = directory.session()
                    AppLock.Main.state.value != LockState.Locked && current.member?.value == attempt.creator &&
                        current.endpoints == rpc.pair && (attempt.index == null || current.active?.value == attempt.multisig)
                })
        }
    }

    suspend fun pending(key: JournalKey) = withContext(Dispatchers.IO) { journal.load(key) }

    private suspend fun available(order: GovernanceTransaction) {
        ensureTransfer(pending(order.key) == null, PREVIOUS)
        if (order !is SquadronCreation) {
            ensureTransfer(!withContext(Dispatchers.IO) { pendingSend(order.multisig) }, SEND_PENDING)
            ensureTransfer(!withContext(Dispatchers.IO) { pendingSwap(order.multisig) }, SWAP_PENDING)
            ensureTransfer(!withContext(Dispatchers.IO) { pendingPosition(order.multisig) }, POSITION_PENDING)
        }
        ensureTransfer(active(order), CHANGED)
    }

    private suspend fun save(key: JournalKey, expected: GovernanceAttempt?, next: GovernanceAttempt?) =
        withContext(Dispatchers.IO) { journal.replace(key, expected, next) }

    suspend fun preview(plan: GovernancePlan): GovernanceReview {
        available(plan.order)
        rpc.mainnet()
        val state = rpc.inspect(plan, plan.minSlot)
        val hash = rpc.freshHash(state.accounts.slot)
        val cost = rpc.governanceCost(state, hash)
        val fresh = rpc.inspect(plan, maxOf(hash.slot, state.accounts.slot))
        state.unchanged(fresh)
        rpc.checkHash(hash, fresh.accounts.slot)
        available(plan.order)
        return GovernanceReview(fresh, hash, cost, now())
    }

    private suspend fun check(review: GovernanceReview, floor: Long, simulate: Boolean): Long {
        ensureTransfer(active(review.state.order), CHANGED)
        ensureTransfer(review.current(now()), EXPIRED)
        rpc.mainnet()
        if (simulate) ensureTransfer(rpc.governanceCost(review.state, review.block) == review.cost, CHANGED)
        val latest = rpc.inspect(review.state.plan, floor)
        review.state.unchanged(latest)
        rpc.checkHash(review.block, latest.accounts.slot)
        ensureTransfer(active(review.state.order), CHANGED)
        ensureTransfer(review.current(now()), EXPIRED)
        return latest.accounts.slot
    }

    suspend fun submit(
        review: GovernanceReview,
        signer: CreationSigner? = null,
        progress: (String) -> Unit = {},
    ): GovernanceResult {
        val order = review.state.order
        val key = order.key
        ensureTransfer(ProposalReservations.take(key.key), IN_PROGRESS)
        try {
            available(order)
            progress("Checking costs and account changes…")
            val slot = check(review, review.state.accounts.slot, simulate = true)
            val coroutine = currentCoroutineContext()
            fun activeNow() = coroutine[Job]?.isActive == true && active(order) && review.current(now())
            val envelope = withContext(Dispatchers.Default) { review.envelope(signer) }
            ensureTransfer(activeNow(), EXPIRED)
            val attempt = GovernanceAttempt.new(review, slot)
            save(key, null, attempt)
            var authorized: Long? = null
            var reason: String? = null
            progress("Waiting for your wallet…")
            val result = wallet.sign(envelope, ::activeNow) {
                try {
                    coroutine.ensureActive()
                    val current = check(review, slot, simulate = false)
                    ensureTransfer(activeNow(), EXPIRED)
                    authorized = current
                    true
                } catch (failure: Exception) {
                    reason = transferProblem(failure)
                    false
                }
            }
            if (result !is SignOutcome.Signed) {
                if (result is SignOutcome.Sent || result is SignOutcome.Unsettled ||
                    (result is SignOutcome.TimedOut && result.requestSent)
                ) return GovernanceResult.Pending(attempt)
                save(key, attempt, null)
                val message = reason ?: when (result) {
                    SignOutcome.Declined -> "You declined in the wallet."
                    is SignOutcome.Altered -> "The wallet changed the transaction. Nothing was submitted by this app."
                    is SignOutcome.Unsupported -> "Choose a wallet that can sign without sending."
                    is SignOutcome.OtherAccount -> "The wallet returned a different signing account."
                    is SignOutcome.Refused -> "The request no longer matches your review."
                    else -> "The wallet didn’t sign. Check the connection and try again."
                }
                return GovernanceResult.Stopped(message)
            }
            val signed = try {
                val authorizedSlot = authorized ?: throw SendStop(reason ?: CHANGED)
                ensureTransfer(activeNow(), EXPIRED)
                progress("Checking the wallet signature…")
                val signature = withContext(Dispatchers.Default) { verifiedGovernanceSignature(envelope, result) }
                val current = check(review, authorizedSlot, simulate = false)
                attempt.copy(signature = signature, minSlot = current)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                save(key, attempt, null)
                throw failure
            }
            save(key, attempt, signed)
            progress(if (signed.index == null) "Submitting the squadron…" else "Submitting proposal #${signed.index}…")
            coroutine.ensureActive()
            ensureTransfer(activeNow(), EXPIRED)
            val sent = submitter.sendSigned(result.transaction())
            if (sent !is SendResult.Sent || sent.signature != signed.signature) return GovernanceResult.Pending(signed)
            progress("Checking confirmation…")
            return reconcileLocked(signed)
        } finally {
            ProposalReservations.release(key.key)
        }
    }

    private suspend fun retire(attempt: GovernanceAttempt) = withContext(Dispatchers.IO) {
        ensureTransfer(ownsReceipt(attempt), RECEIPT_OWNER)
        journal.replace(attempt.key, attempt, null)
    }

    suspend fun reconcile(attempt: GovernanceAttempt): GovernanceResult {
        ensureTransfer(ownsReceipt(attempt), RECEIPT_OWNER)
        val key = attempt.key
        if (!ProposalReservations.take(key.key)) return GovernanceResult.Pending(attempt)
        return try {
            ensureTransfer(pending(key) == attempt, PREVIOUS)
            reconcileLocked(attempt)
        } finally {
            ProposalReservations.release(key.key)
        }
    }

    private fun statusValid(attempt: GovernanceAttempt, status: SignatureStatus, failed: Boolean) {
        ensureTransfer(attempt.signature == status.signature && status.slot >= attempt.minSlot &&
            status.confirmationStatus in setOf(Commitment.V_confirmed, Commitment.V_finalized) &&
            (status.err != null) == failed, STOP)
    }

    private suspend fun reconcileLocked(attempt: GovernanceAttempt): GovernanceResult {
        rpc.mainnet()
        val status = attempt.signature?.let { submitter.status(it, attempt.expires) }
        if (status is SignatureCheckResult.FailedOnChain) {
            statusValid(attempt, status.status, true)
            retire(attempt)
            return GovernanceResult.Stopped("The transaction failed on chain. Review again before trying another request.")
        }
        val landed = (status as? SignatureCheckResult.Landed)?.status
        if (landed != null) statusValid(attempt, landed, false)
        val expired = when (status) {
            is SignatureCheckResult.Expired ->
                minOf(status.primaryBlockHeight, status.secondaryBlockHeight) > attempt.expires
            null -> rpc.expired(attempt.expires)
            else -> false
        }
        val id = attempt.multisig
        val read = rpc.verified(listOfNotNull(id, attempt.transaction, attempt.proposal),
            maxOf(landed?.slot ?: 0, attempt.minSlot))
        val row = read[id]
        var empty = false
        var matching = false
        var collision = false
        if (attempt.index == null) {
            if (row == null) empty = true else {
                val roster = verifiedRoster(row, id)
                ensureTransfer(roster.createKey == attempt.createKey && !roster.controlled, STOP)
                val original = SquadronCreation(attempt.creator, requireNotNull(attempt.createKey),
                    requireNotNull(attempt.treasury), roster.permissions(), roster.threshold, roster.timeLock,
                    roster.rentCollector != null)
                matching = original.rentCollector == roster.rentCollector && original.intent().payloadHash == attempt.payload
            }
        } else {
            val roster = verifiedRoster(row, id)
            val tx = read[requireNotNull(attempt.transaction)]
            val proposal = read[requireNotNull(attempt.proposal)]
            val reached = roster.transactionIndex.toBigInteger() >= attempt.index.toBigInteger()
            if (tx != null && proposal != null) {
                ensureTransfer(reached, STOP)
                matching = configPayload(read, id, attempt.index, false) == (attempt.creator to attempt.payload)
                collision = !matching
            } else empty = tx == null && proposal == null && !reached
        }
        if (matching) {
            retire(attempt)
            return GovernanceResult.Confirmed(attempt, landed?.slot ?: read.slot, landed != null)
        }
        if (expired && (empty || collision)) {
            retire(attempt)
            return GovernanceResult.Stopped(if (collision) "Another proposal used that number. Check proposal history."
                else "The request expired without landing. Review again before trying another request.")
        }
        ensureTransfer(!collision && !(!empty && attempt.index == null), STOP)
        return GovernanceResult.Pending(attempt)
    }
}
