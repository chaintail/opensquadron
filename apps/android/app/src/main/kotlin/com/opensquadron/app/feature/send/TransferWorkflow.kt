package com.opensquadron.app.feature.send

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
import com.opensquadron.app.feature.swap.DeviceSwapJournal
import com.opensquadron.app.feature.swap.POSITION_PENDING
import com.opensquadron.app.feature.swap.SWAP_PENDING
import opensquadron.chaincore.model.Address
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
import opensquadron.chaincore.rpc.RpcTransportException
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.TransferEnvelope
import opensquadron.chaincore.tx.create.TransferProposal

internal fun transferProblem(failure: Exception): String = when (failure) {
    is CancellationException -> throw failure
    is SendStop -> failure.detail
    is VerificationMismatchException -> STOP
    is RpcTransportException -> if (failure.httpStatus == 429) "A provider is busy. Wait a moment and try again." else UNAVAILABLE
    is IllegalArgumentException -> "Couldn’t verify the account data. Refresh and check the addresses."
    else -> UNAVAILABLE
}

internal data class TransferReview(
    val state: TransferState,
    val block: RecentHash,
    val cost: ProposalCost,
    val reviewedAt: Long,
    private val accepts: ((TransferProposal) -> Boolean)? = null,
) {
    val envelope = TransferEnvelope(state.proposal, block.hash, block.expires)
    val proposal get() = state.proposal
    fun requestActive(): Boolean {
        val check = accepts ?: return proposal.additional?.requestHash == null && state.draft.lookups == null
        return runCatching { check(proposal) }.getOrDefault(false)
    }
    fun current(elapsed: Long) = elapsed - reviewedAt in 0 until MAX_QUOTE_AGE_MS
}

internal interface TransferSubmitter {
    suspend fun sendSigned(bytes: ByteArray): SendResult
    suspend fun status(signature: Sig, expires: Long): SignatureCheckResult
}

internal fun interface TransferWallet {
    suspend fun sign(
        envelope: TransferEnvelope,
        canRelease: () -> Boolean,
        beforeRelease: suspend () -> Boolean,
    ): SignOutcome
}

internal class DeviceTransferWallet(private val context: Context) : TransferWallet {
    override suspend fun sign(
        envelope: TransferEnvelope,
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

internal sealed interface TransferResult {
    data class Pending(val attempt: PendingTransfer) : TransferResult
    data class Created(val attempt: PendingTransfer, val slot: Long, val confirmedSignature: Boolean) : TransferResult
    data class Stopped(val detail: String) : TransferResult
}

/** Check the wallet return independently against the locally reconstructed single-signer wire. */
internal fun verifiedSignature(envelope: TransferEnvelope, signed: SignOutcome.Signed): Sig {
    val problem = "The wallet returned a different transaction or signature."
    val expected = envelope.proposal.transaction(envelope.blockhash)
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

internal class TransferWorkflow(
    private val rpc: TransferRpc,
    private val wallet: TransferWallet,
    private val submitter: TransferSubmitter,
    private val journal: TransferJournal,
    private val active: (SendScope) -> Boolean,
    private val now: () -> Long = SystemClock::elapsedRealtime,
    private val pendingConfig: (String) -> Boolean = { false },
    private val pendingSwap: (String) -> Boolean = { false },
    private val pendingPosition: (String) -> Boolean = { false },
) {
    companion object {
        fun live(context: Context, scope: SendScope, active: (SendScope) -> Boolean): TransferWorkflow {
            val pair = scope.endpoints
            val gateway = LiveSignChainGateway(pair.primary, pair.secondary)
            val submitter = object : TransferSubmitter {
                override suspend fun sendSigned(bytes: ByteArray) = gateway.sendSignedTransaction(bytes)
                override suspend fun status(signature: Sig, expires: Long) = gateway.checkSignatureStatus(signature, expires)
            }
            val app = context.applicationContext
            val settings = DeviceGovernanceJournal(app)
            val swaps = DeviceSwapJournal(app)
            val positions = DeviceSwapJournal(app, positions = true)
            return TransferWorkflow(DualTransferRpc(pair), DeviceTransferWallet(app), submitter, DeviceTransferJournal(app), active,
                pendingConfig = { settings.load(JournalKey.Config(it)) != null },
                pendingSwap = { swaps.load(it) != null },
                pendingPosition = { positions.load(it) != null })
        }
    }

    suspend fun pending(multisig: String) = withContext(Dispatchers.IO) { journal.load(multisig) }

    private suspend fun available(multisig: String) {
        ensureTransfer(pending(multisig) == null, "A previous transfer needs a status check.")
        ensureTransfer(!withContext(Dispatchers.IO) { pendingConfig(multisig) }, CONFIG_PENDING)
        ensureTransfer(!withContext(Dispatchers.IO) { pendingSwap(multisig) }, SWAP_PENDING)
        ensureTransfer(!withContext(Dispatchers.IO) { pendingPosition(multisig) }, POSITION_PENDING)
    }

    private suspend fun update(attempt: PendingTransfer, expected: PendingTransfer?, next: PendingTransfer?) {
        withContext(Dispatchers.IO) { journal.update(attempt.proposal.multisig, expected, next) }
    }

    private fun requireScope(scope: SendScope) {
        ensureTransfer(active(scope) && rpc.pair == scope.endpoints, "Wallet, squadron or providers changed. Reopen Send.")
    }

    /** A request may copy fields only into the live manual form. This check receives no
     * request data, so an untrusted string cannot select a provider, mint or account to fetch. */
    suspend fun recheckPayment(scope: SendScope, reload: suspend () -> SendBalances): SendBalances {
        requireScope(scope)
        available(scope.multisig.value)
        val latest = reload()
        available(scope.multisig.value)
        requireScope(scope)
        return latest
    }

    suspend fun preview(
        draft: TransferDraft,
        minSlot: Long,
        accepts: ((TransferProposal) -> Boolean)? = null,
    ): TransferReview {
        requireScope(draft.scope)
        available(draft.scope.multisig.value)
        rpc.mainnet()
        val state = rpc.transferState(draft, minSlot)
        ensureTransfer((state.proposal.additional?.requestHash == null && draft.lookups == null) || accepts != null, CHANGED)
        ensureTransfer(accepts?.invoke(state.proposal) != false, CHANGED)
        val block = rpc.freshHash(state.accounts.slot)
        val cost = rpc.simulatedCost(state, block)
        rpc.checkHash(block, state.accounts.slot)
        val current = rpc.transferState(draft, maxOf(state.accounts.slot, block.slot), state.proposal)
        state.checkUnchanged(current)
        requireScope(draft.scope)
        ensureTransfer(accepts?.invoke(current.proposal) != false, CHANGED)
        return TransferReview(current, block, cost, now(), accepts)
    }

    /**
     * Simulations run again immediately before opening the wallet. Both the pre-wallet and
     * post-wallet checks finish with the same complete, independent account read.
     */
    private suspend fun current(review: TransferReview, beforeWallet: Boolean, minSlot: Long): Long {
        val state = review.state
        requireScope(state.draft.scope)
        ensureTransfer(review.current(now()), EXPIRED)
        ensureTransfer(review.requestActive(), CHANGED)
        rpc.mainnet()
        if (beforeWallet) ensureTransfer(rpc.simulatedCost(state, review.block) == review.cost, CHANGED)
        rpc.checkHash(review.block, minSlot)
        val current = rpc.transferState(state.draft, minSlot, state.proposal)
        state.checkUnchanged(current)
        requireScope(state.draft.scope)
        ensureTransfer(review.current(now()), EXPIRED)
        ensureTransfer(review.requestActive(), CHANGED)
        return current.accounts.slot
    }

    suspend fun submit(
        review: TransferReview,
        acknowledgedRequest: String? = null,
        progress: (String) -> Unit = {},
    ): TransferResult {
        ensureTransfer(acknowledgedRequest == review.proposal.additional?.repeatedRequest && review.requestActive(), CHANGED)
        val scope = review.state.draft.scope
        val key = JournalKey.Config(scope.multisig.value).key
        ensureTransfer(ProposalReservations.take(key), IN_PROGRESS)
        try {
            available(scope.multisig.value)
            progress("Checking balances, fees and simulations…")
            val slot = current(review, beforeWallet = true, review.state.accounts.slot)
            val attempt = PendingTransfer(review.proposal.copy(memo = null), review.block.expires, slot, review.cost)
            // A crash while the external wallet is open is a pending result, never permission to try twice.
            update(attempt, null, attempt)
            val signing = currentCoroutineContext()
            fun canRelease() = signing[kotlinx.coroutines.Job]?.isActive == true && active(scope) &&
                review.current(now()) && review.requestActive()
            if (!canRelease()) {
                update(attempt, attempt, null)
                throw SendStop(EXPIRED)
            }
            progress("Waiting for the wallet…")
            var checkedSlot: Long? = null
            var refused: String? = null
            val result = wallet.sign(review.envelope, ::canRelease) {
                try {
                    signing.ensureActive()
                    val authorized = current(review, beforeWallet = false, slot)
                    ensureTransfer(canRelease(), EXPIRED)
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
                ) return TransferResult.Pending(attempt)
                update(attempt, attempt, null)
                return TransferResult.Stopped(when (result) {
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
                ensureTransfer(canRelease(), EXPIRED)
                val signature = withContext(Dispatchers.Default) { verifiedSignature(review.envelope, result) }
                progress("Checking the signed proposal…")
                val finalSlot = current(review, beforeWallet = false, authorized)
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
            ensureTransfer(canRelease(), EXPIRED)
            val sent = submitter.sendSigned(result.transaction())
            if (sent !is SendResult.Sent || sent.signature != signed.signature) return TransferResult.Pending(signed)
            progress("Checking confirmation…")
            return check(signed)
        } finally {
            ProposalReservations.release(key)
        }
    }

    private fun requireOwner(attempt: PendingTransfer) {
        val p = attempt.proposal
        val owner = SendScope(Address(p.multisig), p.vaultIndex, Address(p.creator), rpc.pair)
        ensureTransfer(active(owner), "Connect the wallet that started this transfer to check its status.")
    }

    private suspend fun retire(attempt: PendingTransfer) = withContext(Dispatchers.IO) {
        requireOwner(attempt)
        journal.update(attempt.proposal.multisig, attempt, null)
    }

    suspend fun reconcile(attempt: PendingTransfer): TransferResult {
        requireOwner(attempt)
        val key = JournalKey.Config(attempt.proposal.multisig).key
        if (!ProposalReservations.take(key)) return TransferResult.Pending(attempt)
        try {
            ensureTransfer(pending(attempt.proposal.multisig) == attempt, "Transfer status changed. Refresh this screen.")
            return check(attempt)
        } finally {
            ProposalReservations.release(key)
        }
    }

    private suspend fun check(attempt: PendingTransfer): TransferResult {
        val p = attempt.proposal
        rpc.mainnet()
        val status = attempt.signature?.let { submitter.status(it, attempt.expires) }
        if (status is SignatureCheckResult.FailedOnChain) {
            verifyStatus(status.status, attempt, failed = true)
            retire(attempt)
            return TransferResult.Stopped("The proposal failed on chain. Check balances and review a new proposal.")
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
            if (!accounts.matchesProposal(p, creating = false)) {
                ensureTransfer(expired, STOP)
                retire(attempt)
                return TransferResult.Stopped("Another proposal used this number. Check history and review again.")
            }
            retire(attempt)
            return TransferResult.Created(attempt, landed?.slot ?: accounts.slot, landed != null)
        }
        if (expired && accounts[p.transactionAddress] == null && accounts[p.proposalAddress] == null &&
            BigInteger(roster.transactionIndex) < BigInteger(p.index)
        ) {
            retire(attempt)
            return TransferResult.Stopped("The request expired and no proposal was created. Review again.")
        }
        return TransferResult.Pending(attempt)
    }

    private fun verifyStatus(status: SignatureStatus, attempt: PendingTransfer, failed: Boolean) {
        ensureTransfer(status.signature == attempt.signature && status.slot >= attempt.minSlot &&
            status.confirmationStatus in setOf(Commitment.V_confirmed, Commitment.V_finalized) &&
            (status.err != null) == failed, STOP)
    }
}
