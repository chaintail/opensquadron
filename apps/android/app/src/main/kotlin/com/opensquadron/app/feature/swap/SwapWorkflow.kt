package com.opensquadron.app.feature.swap

import android.content.Context
import android.os.SystemClock
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.members.CONFIG_PENDING
import com.opensquadron.app.feature.members.DeviceGovernanceJournal
import com.opensquadron.app.feature.members.IN_PROGRESS
import com.opensquadron.app.feature.members.JournalKey
import com.opensquadron.app.feature.members.ProposalReservations
import com.opensquadron.app.feature.sign.LiveSignChainGateway
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.wallet.Ed25519
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import java.math.BigInteger
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.rpc.Base58
import com.opensquadron.app.feature.members.SEND_PENDING
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.DeviceTransferJournal
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.ProposalCost
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.TransferSubmitter
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.send.transferProblem
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

internal data class SwapReview(
    val state: SwapEvidence,
    val block: RecentHash,
    val cost: ProposalCost,
) {
    val quote get() = state.proposal.quote
    val envelope = SwapEnvelope(state.proposal, block)
    val proposal get() = state.proposal.receipt
    fun current(elapsed: Long) = quote.fresh(elapsed)
}

internal fun interface SwapWallet {
    suspend fun sign(
        envelope: SwapEnvelope,
        canRelease: () -> Boolean,
        beforeRelease: suspend () -> Boolean,
    ): SignOutcome
}

internal class DeviceSwapWallet(private val context: Context) : SwapWallet {
    override suspend fun sign(
        envelope: SwapEnvelope,
        canRelease: () -> Boolean,
        beforeRelease: suspend () -> Boolean,
    ): SignOutcome {
        val verifier = TransactionVerifier { prepared, connected, intent ->
            val wire = runCatching { envelope.checkedWire(prepared, connected, intent) }.getOrNull()
            if (wire != null && canRelease()) VerifierVerdict.Pass(wire)
            else VerifierVerdict.Refuse("declarationMismatch", "The transaction no longer matches this review.")
        }
        val bridge = WalletBridge(
            MwaWalletTransport.Main, verifier, PreferencesAuthorizationStore(context), trips = AppLock.Main,
            beforeRelease = { prepared, intent ->
                canRelease() && envelope.checkedWire(prepared, envelope.proposal.creator, intent) != null &&
                    beforeRelease() && canRelease()
            },
        )
        // A submission is possible only after the handset has checked the wallet's signed bytes.
        return bridge.sign(envelope.prepared(), envelope.proposal.intent(), SignRoute.SignOnly)
    }
}

internal sealed interface SwapResult {
    data class Pending(val attempt: PendingSwap) : SwapResult
    data class Created(val attempt: PendingSwap, val slot: Long, val confirmedSignature: Boolean) : SwapResult
    data class Stopped(val detail: String) : SwapResult
}

/** Check the wallet return independently against the locally reconstructed single-signer wire. */
internal fun verifiedSignature(envelope: SwapEnvelope, signed: SignOutcome.Signed): Sig {
    val problem = "The wallet returned a different transaction or signature."
    val expected = envelope.plan.transaction(envelope.blockhash)
    val bytes = signed.transaction()
    val wire = TransactionWire.parse(bytes) ?: throw SendStop(problem)
    val signature = wire.signatures.singleOrNull() ?: throw SendStop(problem)
    val key = Base58.address(envelope.proposal.creator)
    ensureTransfer(bytes.size == expected.wire.size && bytes.first().toInt() == 1 &&
        wire.signerKeys.size == 1 && wire.feePayer.contentEquals(key) &&
        wire.message.contentEquals(expected.message) && Base58.encode(signature) == signed.signature &&
        Ed25519.verify(key, wire.message, signature), problem)
    return Sig(signed.signature)
}

internal class SwapWorkflow(
    private val scope: SwapScope,
    private val rpc: TransferRpc,
    private val router: SwapRouter,
    private val wallet: SwapWallet,
    private val submitter: TransferSubmitter,
    private val journal: SwapJournal,
    private val active: (SwapScope) -> Boolean,
    private val pendingConfig: (String) -> Boolean = { false },
    private val pendingSend: (String) -> Boolean = { false },
    private val now: () -> Long = SystemClock::elapsedRealtime,
    private val pendingPosition: (String) -> Boolean = { false },
) {
    companion object {
        fun live(context: Context, scope: SwapScope, active: (SwapScope) -> Boolean): SwapWorkflow {
            val pair = scope.endpoints
            val gateway = LiveSignChainGateway(pair.primary, pair.secondary)
            val submitter = object : TransferSubmitter {
                override suspend fun sendSigned(bytes: ByteArray) = gateway.sendSignedTransaction(bytes)
                override suspend fun status(signature: Sig, expires: Long) = gateway.checkSignatureStatus(signature, expires)
            }
            val app = context.applicationContext
            val settings = DeviceGovernanceJournal(app)
            val transfers = DeviceTransferJournal(app)
            val positions = DeviceSwapJournal(app, positions = true)
            return SwapWorkflow(scope, DualTransferRpc(pair), JupiterClient, DeviceSwapWallet(app), submitter,
                DeviceSwapJournal(app), active, { settings.load(JournalKey.Config(it)) != null },
                { transfers.load(it) != null }, pendingPosition = { positions.load(it) != null })
        }
    }

    private val release = VaultSubmission(scope, rpc, wallet, submitter, journal, active, ::available)
    suspend fun pending() = release.pending()
    fun owns(attempt: PendingSwap) = release.owns(attempt)
    suspend fun reconcile(attempt: PendingSwap) = release.reconcile(attempt)

    private suspend fun available(multisig: String) = withContext(Dispatchers.IO) {
        ensureTransfer(multisig == scope.multisig.value && journal.load(multisig) == null, SWAP_PENDING)
        ensureTransfer(!pendingConfig(multisig), CONFIG_PENDING)
        ensureTransfer(!pendingSend(multisig), SEND_PENDING)
        ensureTransfer(!pendingPosition(multisig), POSITION_PENDING)
    }

    private fun requireScope(expected: SwapScope) {
        ensureTransfer(scope == expected && active(scope) && rpc.pair == scope.endpoints,
            "Wallet, squadron or providers changed. Reopen Swap.")
    }

    suspend fun quote(order: SwapOrder): SwapQuote {
        requireScope(order.scope)
        val requested = now()
        val payload = router.build(order)
        val quote = withContext(Dispatchers.Default) { parseQuote(order, payload, requested) }
        requireScope(order.scope)
        ensureTransfer(quote.fresh(now()), STALE_ROUTE)
        return quote
    }

    suspend fun preview(quote: SwapQuote, minSlot: Long): SwapReview {
        requireScope(quote.order.scope)
        ensureTransfer(scope.member != null, SWAP_PERMISSION)
        ensureTransfer(quote.fresh(now()), STALE_ROUTE)
        available(scope.multisig.value)
        rpc.mainnet()
        val state = rpc.swapEvidence(quote, minSlot)
        val block = rpc.freshHash(state.pinned.slot)
        val cost = rpc.swapCost(state, block)
        rpc.checkHash(block, state.pinned.slot)
        val current = rpc.swapEvidence(quote, maxOf(state.pinned.slot, block.slot), state.proposal.receipt)
        state.checkUnchanged(current)
        requireScope(quote.order.scope)
        available(scope.multisig.value)
        ensureTransfer(quote.fresh(now()), STALE_ROUTE)
        return SwapReview(current, block, cost)
    }

    /** Recheck the reviewed route and fresh market floor on both sides of signing. A signing-only
     * authorization has its own full read after wallet reauthorization, before byte release. */
    private suspend fun current(review: SwapReview, beforeWallet: Boolean, minSlot: Long,
        refresh: Boolean = true): Long = coroutineScope {
        requireScope(review.quote.order.scope)
        ensureTransfer(review.current(now()), STALE_ROUTE)
        val live = if (refresh) async { quote(review.quote.order) } else null
        rpc.mainnet()
        val state = review.state
        val current = rpc.swapEvidence(review.quote, minSlot, review.proposal)
        state.checkUnchanged(current)
        // Do not submit using a pre-wallet fee estimate or stale execution effects.
        if (beforeWallet || refresh) ensureTransfer(rpc.swapCost(current, review.block) == review.cost, CHANGED)
        rpc.checkHash(review.block, current.pinned.slot)
        live?.await()?.let { review.quote.checkRefresh(it, now()) }
        requireScope(review.quote.order.scope)
        ensureTransfer(review.current(now()), STALE_ROUTE)
        current.pinned.slot
    }

    suspend fun submit(review: SwapReview, progress: (String) -> Unit = {}): SwapResult {
        requireScope(review.quote.order.scope)
        return release.submit(review.envelope, review.block, review.state.pinned.slot, STALE_ROUTE, progress,
            { review.current(now()) }) { step, slot ->
            current(review, beforeWallet = step == ReviewCheck.BeforeWallet, slot, refresh = step != ReviewCheck.Authorized)
        }
    }
}

internal enum class ReviewCheck { BeforeWallet, Authorized, Signed }

/** Swaps and position requests share only the release of a verified vault proposal.
 * Each workflow has its own journal, immutable plan and independent evidence checks. */
internal class VaultSubmission(
    private val scope: SwapScope,
    private val rpc: TransferRpc,
    private val wallet: SwapWallet,
    private val submitter: TransferSubmitter,
    private val journal: SwapJournal,
    private val active: (SwapScope) -> Boolean,
    private val available: suspend (String) -> Unit,
) {
    suspend fun pending() = withContext(Dispatchers.IO) { journal.load(scope.multisig.value) }

    fun owns(attempt: PendingSwap) = scope.member?.value == attempt.proposal.creator &&
        scope.multisig.value == attempt.proposal.multisig && active(scope) && scope.endpoints == rpc.pair

    private suspend fun update(attempt: PendingSwap, expected: PendingSwap?, next: PendingSwap?) {
        withContext(Dispatchers.IO) {
            ensureTransfer(owns(attempt), WRONG_WALLET)
            journal.update(attempt.proposal.multisig, expected, next)
        }
    }

    suspend fun submit(
        envelope: SwapEnvelope, block: RecentHash, minSlot: Long, stale: String,
        progress: (String) -> Unit, current: () -> Boolean,
        checkReview: suspend (ReviewCheck, Long) -> Long,
    ): SwapResult {
        val proposal = envelope.proposal
        ensureTransfer(scope.endpoints == rpc.pair && proposal.multisig == scope.multisig.value &&
            proposal.creator == scope.member?.value && proposal.vaultIndex == scope.vaultIndex &&
            envelope.blockhash == block.hash && envelope.prepared().lastValidBlockHeight == block.expires &&
            active(scope) && current(), stale)
        val key = JournalKey.Config(scope.multisig.value).key
        ensureTransfer(ProposalReservations.take(key), IN_PROGRESS)
        try {
            available(scope.multisig.value)
            progress("Checking balances, fees and simulations…")
            val slot = checkReview(ReviewCheck.BeforeWallet, minSlot)
            ensureTransfer(slot >= minSlot, CHANGED)
            val attempt = PendingSwap(envelope.proposal, block.expires, slot)
            // A crash while the external wallet is open is a pending result, never permission to try twice.
            update(attempt, null, attempt)
            val signing = currentCoroutineContext()
            fun canRelease() = signing[kotlinx.coroutines.Job]?.isActive == true && active(scope) && current()
            if (!canRelease()) {
                update(attempt, attempt, null)
                throw SendStop(stale)
            }
            progress("Waiting for the wallet…")
            var checkedSlot: Long? = null
            var refused: String? = null
            val result = wallet.sign(envelope, ::canRelease) {
                try {
                    signing.ensureActive()
                    val authorized = checkReview(ReviewCheck.Authorized, slot)
                    ensureTransfer(canRelease(), stale)
                    ensureTransfer(authorized >= slot, CHANGED)
                    checkedSlot = authorized
                    true
                } catch (failure: Exception) {
                    refused = transferProblem(failure)
                    false
                }
            }
            if (result !is SignOutcome.Signed) {
                if (result is SignOutcome.Sent || result is SignOutcome.Unsettled ||
                    (result is SignOutcome.TimedOut && result.requestSent)
                ) return SwapResult.Pending(attempt)
                update(attempt, attempt, null)
                return SwapResult.Stopped(when (result) {
                    SignOutcome.Declined -> "You declined in the wallet."
                    SignOutcome.Busy -> "A wallet request is already open."
                    is SignOutcome.Unsupported -> "Use a wallet that supports signing without sending."
                    is SignOutcome.Altered -> "The wallet changed the transaction. Nothing was sent by this app."
                    is SignOutcome.Refused -> refused ?: "The transaction didn’t match the current review."
                    is SignOutcome.OtherAccount -> "The wallet returned a different account."
                    else -> "The wallet didn’t sign. Check your connection and try again."
                })
            }
            val signed = try {
                val authorized = checkedSlot ?: throw SendStop(refused ?: CHANGED)
                ensureTransfer(canRelease(), stale)
                val signature = withContext(Dispatchers.Default) { verifiedSignature(envelope, result) }
                progress("Checking the signed proposal…")
                val finalSlot = checkReview(ReviewCheck.Signed, authorized)
                ensureTransfer(finalSlot >= authorized, CHANGED)
                attempt.copy(signature = signature, minSlot = finalSlot)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                // The sign-only response never left this device.
                update(attempt, attempt, null)
                throw failure
            }
            update(attempt, attempt, signed)
            signing.ensureActive()
            progress("Submitting proposal #${signed.proposal.index}…")
            ensureTransfer(canRelease(), stale)
            try {
                val sent = submitter.sendSigned(result.transaction())
                if (sent !is SendResult.Sent || sent.signature != signed.signature) return SwapResult.Pending(signed)
                progress("Checking confirmation…")
                return check(signed)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                // The submission may have escaped. Keep the exact signed receipt until reconciliation.
                if (pending() == signed) return SwapResult.Pending(signed)
                throw failure
            }
        } finally {
            ProposalReservations.release(key)
        }
    }

    suspend fun reconcile(attempt: PendingSwap): SwapResult {
        ensureTransfer(owns(attempt), WRONG_WALLET)
        val key = JournalKey.Config(attempt.proposal.multisig).key
        if (!ProposalReservations.take(key)) return SwapResult.Pending(attempt)
        try {
            ensureTransfer(pending() == attempt, "Proposal status changed. Refresh this screen.")
            return check(attempt)
        } finally {
            ProposalReservations.release(key)
        }
    }

    private suspend fun check(attempt: PendingSwap): SwapResult {
        ensureTransfer(owns(attempt), WRONG_WALLET)
        val p = attempt.proposal
        rpc.mainnet()
        val status = attempt.signature?.let { submitter.status(it, attempt.expires) }
        if (status is SignatureCheckResult.FailedOnChain) {
            verifyStatus(status.status, attempt, failed = true)
            update(attempt, attempt, null)
            return SwapResult.Stopped("The proposal failed on chain. Check balances and review a new proposal.")
        }
        val landed = (status as? SignatureCheckResult.Landed)?.status
        if (landed != null) verifyStatus(landed, attempt, failed = false)
        val expired = when (status) {
            is SignatureCheckResult.Expired ->
                minOf(status.primaryBlockHeight, status.secondaryBlockHeight) > attempt.expires
            null -> rpc.expired(attempt.expires)
            else -> false
        }
        val accounts = rpc.verified(listOf(p.multisig, p.transactionAddress, p.proposalAddress),
            maxOf(landed?.slot ?: 0L, attempt.minSlot))
        val roster = multisigAccount(accounts[p.multisig], p.multisig)
        if (accounts[p.transactionAddress] != null && accounts[p.proposalAddress] != null) {
            ensureTransfer(BigInteger(roster.transactionIndex) >= BigInteger(p.index), STOP)
            if (!accounts.matchesVaultReceipt(p, creating = false, STOP)) {
                ensureTransfer(expired, STOP)
                update(attempt, attempt, null)
                return SwapResult.Stopped("Another proposal used this number. Check history and review again.")
            }
            update(attempt, attempt, null)
            return SwapResult.Created(attempt, landed?.slot ?: accounts.slot, landed != null)
        }
        if (expired && accounts[p.transactionAddress] == null && accounts[p.proposalAddress] == null &&
            BigInteger(roster.transactionIndex) < BigInteger(p.index)
        ) {
            update(attempt, attempt, null)
            return SwapResult.Stopped("The request expired and no proposal was created. Review again.")
        }
        return SwapResult.Pending(attempt)
    }

    private fun verifyStatus(status: SignatureStatus, attempt: PendingSwap, failed: Boolean) {
        ensureTransfer(status.signature == attempt.signature && status.slot >= attempt.minSlot &&
            status.confirmationStatus in setOf(Commitment.V_confirmed, Commitment.V_finalized) &&
            (status.err != null) == failed, STOP)
    }
}
