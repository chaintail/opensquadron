package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.Ed25519
import com.opensquadron.app.wallet.MAX_TRANSACTION_BYTES
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.delay
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58

/** A fully verified, built and locally checked transaction ready for hold-to-confirm. */
data class PreparedSignContext(
    val action: SignFlowAction,
    val snapshot: VerifiedProposalSnapshot,
    val preparedTx: PreparedTx,
    val intent: SignIntent,
    val executeCheck: SimulationCheck?,
    val preparedAtLocalMs: Long,
)

/** Result of [PrepareSignUseCase]. */
sealed interface PrepareSignOutcome {
    data class Ready(val context: PreparedSignContext) : PrepareSignOutcome

    data class Blocked(
        val snapshot: VerifiedProposalSnapshot?,
        val block: SignBlock,
        val executeCheck: SimulationCheck? = null,
    ) : PrepareSignOutcome

    data class Error(
        val message: String,
        val snapshot: VerifiedProposalSnapshot? = null,
    ) : PrepareSignOutcome
}

/**
 * Use-case 1: verifies a proposal from two independent RPC endpoints, checks member permissions
 * and time lock, builds the transaction natively (running execute simulation as a mandatory gate
 * for execute actions), and verifies the built bytes against the local [TransactionVerifier].
 *
 * Never opens a wallet or sends a transaction.
 */
class PrepareSignUseCase(
    private val gateway: SignChainGateway,
    private val verifier: TransactionVerifier,
    private val evidenceStore: VerifiedEvidenceStore? = null,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
) {
    suspend fun execute(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address?,
    ): PrepareSignOutcome {
        if (signer == null) {
            return PrepareSignOutcome.Blocked(snapshot = null, block = SignBlock.NotConnected)
        }

        val readResult = try {
            gateway.readVerifiedProposal(multisig, index)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return PrepareSignOutcome.Error(error.message ?: "Could not read proposal from chain.")
        }

        val snapshot = when (readResult) {
            is SignReadResult.Success -> readResult.snapshot
            is SignReadResult.EndpointMismatch -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = null,
                    block = SignBlock.EndpointMismatch(readResult.endpoints, readResult.read),
                )
            }
            is SignReadResult.NotFound -> {
                return PrepareSignOutcome.Error("Proposal #${index.value} was not found on chain.")
            }
            is SignReadResult.Failure -> {
                return PrepareSignOutcome.Error(readResult.message)
            }
        }

        if (!snapshot.proposal.read.match) {
            return PrepareSignOutcome.Blocked(
                snapshot = null,
                block = SignBlock.EndpointMismatch(snapshot.proposal.read.endpoints, snapshot.proposal.read),
            )
        }

        val nowMs = nowMsProvider()
        val eligibilityBlock = SignRules.blockFor(action, snapshot, signer, nowMs)
        if (eligibilityBlock != null) {
            return PrepareSignOutcome.Blocked(snapshot = snapshot, block = eligibilityBlock)
        }

        val built = try {
            gateway.prepareTransaction(action, snapshot, signer)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return PrepareSignOutcome.Error(error.message ?: "Could not prepare transaction.", snapshot)
        }

        val (preparedTx, executeCheck) = when (built) {
            is BuildTransactionResult.Prepared -> built.preparedTx to built.executeCheck
            is BuildTransactionResult.EndpointMismatch -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.EndpointMismatch(built.endpoints, built.read),
                )
            }
            is BuildTransactionResult.TimeLocked -> {
                val releaseLocal = snapshot.localTimeFor(built.releaseAtChainMs)
                val remaining = (built.releaseAtChainMs - snapshot.chainTimeAt(nowMsProvider())).coerceAtLeast(1L)
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.TimeLocked(releaseLocal, remaining),
                )
            }
            is BuildTransactionResult.ExecuteSimulationFailed -> {
                val detail = built.check.error ?: "Execute simulation failed."
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.ExecuteCheckFailed(
                        reason = built.check.reason,
                        detail = detail,
                    ),
                    executeCheck = built.check,
                )
            }
            BuildTransactionResult.PreludeRequiresSeparateExecute -> {
                return PrepareSignOutcome.Blocked(
                    snapshot = snapshot,
                    block = SignBlock.ActionUnavailable(
                        ActionUnavailableReason.PreludeRequiresSeparateExecute,
                        "This proposal needs its venue's step before it runs. Approve, then execute.",
                    ),
                )
            }
            is BuildTransactionResult.Failure -> {
                return PrepareSignOutcome.Error(built.message, snapshot)
            }
        }

        // Execute simulation is a hard, non-acknowledgeable gate for execute and approve-and-execute.
        if (action.executesProposal && executeCheck?.verdict != SimulationCheckVerdict.V_confirmed) {
            return PrepareSignOutcome.Blocked(
                snapshot = snapshot,
                block = SignBlock.ExecuteCheckFailed(
                    reason = executeCheck?.reason,
                    detail = executeCheck?.error ?: "Execute simulation did not pass.",
                ),
                executeCheck = executeCheck,
            )
        }

        val intent = SignIntentFactory.intentFor(action, snapshot)
        evidenceStore?.record(snapshot.proposal.multisig, snapshot.proposal.index, snapshot.transactionAccountBytes)

        val verdict = try {
            verifier.verify(preparedTx, signer.value, intent)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            VerifierVerdict.Refuse("malformed", error.message ?: error.javaClass.simpleName)
        }

        return when (verdict) {
            is VerifierVerdict.Refuse -> PrepareSignOutcome.Blocked(
                snapshot = snapshot,
                block = SignBlock.VerificationRefused(verdict.code, verdict.message),
                executeCheck = executeCheck,
            )
            is VerifierVerdict.Pass -> {
                if (action.requiresCompleteDecode && SignRules.hasIncompleteDecode(snapshot)) {
                    PrepareSignOutcome.Blocked(
                        snapshot = snapshot,
                        block = SignRules.incompleteDecodeBlock(snapshot),
                        executeCheck = executeCheck,
                    )
                } else {
                    PrepareSignOutcome.Ready(
                        PreparedSignContext(
                            action = action,
                            snapshot = snapshot,
                            preparedTx = preparedTx,
                            intent = intent,
                            executeCheck = executeCheck,
                            preparedAtLocalMs = nowMsProvider(),
                        ),
                    )
                }
            }
        }
    }
}

/** Progress callbacks emitted while [SubmitSignedActionUseCase] runs. */
sealed interface SubmitProgress {
    data object OpeningWallet : SubmitProgress
    data class Sending(val signature: Sig) : SubmitProgress
}

/** Outcome of [SubmitSignedActionUseCase]. */
sealed interface SubmitSignOutcome {
    data class Confirmed(
        val context: PreparedSignContext,
        val signature: Sig,
        val confirmedAtMs: Long,
        val confirmedSlot: Long,
        val proposalAfter: VerifiedProposalSnapshot?,
        val settlementBaseline: SettlementBaseline?,
        val initialSettlement: Settlement?,
    ) : SubmitSignOutcome

    /** Fresh pre-wallet read showed a changed proposal; wallet stayed closed. */
    data class ProposalChanged(val refreshedContext: PreparedSignContext) : SubmitSignOutcome

    data class Blocked(
        val snapshot: VerifiedProposalSnapshot?,
        val block: SignBlock,
        val executeCheck: SimulationCheck? = null,
    ) : SubmitSignOutcome

    data class Failed(
        val headline: String,
        val message: String,
        val signature: Sig? = null,
        val retryable: Boolean = true,
        val unsettled: Boolean = false,
        val walletSessionOccurred: Boolean = false,
    ) : SubmitSignOutcome

    data class Error(val message: String) : SubmitSignOutcome
}

/**
 * Use-case 2: re-checks freshness if aged, opens exactly one wallet session for one transaction
 * through [WalletBridge.sign], confirms the returned signature through the device's RPC, re-reads
 * the proposal from both endpoints, and observes initial keeper settlement for execute actions.
 */
class SubmitSignedActionUseCase(
    private val walletBridge: WalletBridge,
    private val gateway: SignChainGateway,
    private val prepareUseCase: PrepareSignUseCase,
    private val settlementTracker: SettlementTracker = SettlementTracker.None,
    private val evidenceStore: VerifiedEvidenceStore? = null,
    private val signRoute: SignRoute? = SignRoute.SignAndSend,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
) {
    suspend fun execute(
        context: PreparedSignContext,
        signer: Address,
        onProgress: (SubmitProgress) -> Unit,
    ): SubmitSignOutcome {
        var active = context
        if (active.action.requiresCompleteDecode && SignRules.hasIncompleteDecode(active.snapshot)) {
            return SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignRules.incompleteDecodeBlock(active.snapshot),
                executeCheck = active.executeCheck,
            )
        }
        val ageMs = nowMsProvider() - context.preparedAtLocalMs
        if (ageMs > SignRules.PREPARED_FRESH_MS) {
            when (
                val refreshed = prepareUseCase.execute(
                    multisig = context.snapshot.proposal.multisig,
                    index = context.snapshot.proposal.index,
                    action = context.action,
                    signer = signer,
                )
            ) {
                is PrepareSignOutcome.Ready -> {
                    if (!SignRules.sameShown(context.snapshot, refreshed.context.snapshot)) {
                        return SubmitSignOutcome.ProposalChanged(refreshed.context)
                    }
                    active = refreshed.context
                }
                is PrepareSignOutcome.Blocked -> {
                    return SubmitSignOutcome.Blocked(
                        snapshot = refreshed.snapshot,
                        block = refreshed.block,
                        executeCheck = refreshed.executeCheck,
                    )
                }
                is PrepareSignOutcome.Error -> {
                    return SubmitSignOutcome.Error(refreshed.message)
                }
            }
        }

        if (active.action.requiresCompleteDecode && SignRules.hasIncompleteDecode(active.snapshot)) {
            return SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignRules.incompleteDecodeBlock(active.snapshot),
                executeCheck = active.executeCheck,
            )
        }

        val isKeeperExecute = active.action.executesProposal &&
            SignRules.settlesByKeeper(active.snapshot.proposal.actions)
        val baseline = if (isKeeperExecute) {
            try {
                settlementTracker.captureBaseline(active.snapshot)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }

        evidenceStore?.record(
            active.snapshot.proposal.multisig,
            active.snapshot.proposal.index,
            active.snapshot.transactionAccountBytes,
        )

        onProgress(SubmitProgress.OpeningWallet)
        val effectiveRoute = signRoute ?: if (walletBridge.authorization?.capabilities?.signTransactions == true) {
            SignRoute.SignOnly
        } else {
            SignRoute.SignAndSend
        }
        val outcome = walletBridge.sign(active.preparedTx, active.intent, effectiveRoute)

        return when (outcome) {
            is SignOutcome.Sent -> {
                val signature = try {
                    Sig(outcome.signature)
                } catch (_: IllegalArgumentException) {
                    return SubmitSignOutcome.Failed(
                        headline = "Check proposal",
                        message = "The wallet returned an invalid transaction signature. Check the proposal before signing again.",
                        retryable = true,
                        unsettled = true,
                        walletSessionOccurred = true,
                    )
                }
                onProgress(SubmitProgress.Sending(signature))
                confirmAndFinalize(active, signature, isKeeperExecute, baseline)
            }

            is SignOutcome.Signed -> {
                val signedBytes = outcome.transaction()
                if (!verifySignedBytesBeforeSend(active.preparedTx, signer, signedBytes, outcome.signature)) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = "The wallet returned a signature that does not verify against the checked transaction.",
                        retryable = false,
                        walletSessionOccurred = true,
                    )
                }
                val expectedSig = try {
                    Sig(outcome.signature)
                } catch (_: IllegalArgumentException) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = "The wallet returned an invalid transaction signature.",
                        retryable = false,
                        walletSessionOccurred = true,
                    )
                }
                val sendResult = try {
                    gateway.sendSignedTransaction(signedBytes)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    return SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = error.message ?: "Could not submit the signed transaction.",
                        retryable = true,
                        walletSessionOccurred = true,
                    )
                }
                when (sendResult) {
                    is SendResult.Sent -> {
                        if (sendResult.signature != expectedSig) {
                            return SubmitSignOutcome.Failed(
                                headline = "Check proposal",
                                message = "The RPC returned a different signature than the signed transaction. Check the proposal before signing again.",
                                retryable = true,
                                unsettled = true,
                                walletSessionOccurred = true,
                            )
                        }
                        onProgress(SubmitProgress.Sending(sendResult.signature))
                        confirmAndFinalize(active, sendResult.signature, isKeeperExecute, baseline)
                    }
                    is SendResult.Failure -> SubmitSignOutcome.Failed(
                        headline = "Not sent",
                        message = sendResult.message,
                        retryable = true,
                        walletSessionOccurred = true,
                    )
                }
            }

            SignOutcome.Declined -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = SignRules.WALLET_DECLINED_MESSAGE,
                retryable = true,
                walletSessionOccurred = true,
            )

            SignOutcome.NotConnected -> SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignBlock.NotConnected,
                executeCheck = active.executeCheck,
            )

            SignOutcome.NotAuthorized -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "The wallet withdrew its authorization. Connect again.",
                retryable = false,
                walletSessionOccurred = true,
            )

            is SignOutcome.OtherAccount -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "The wallet returned a different account than ${SignRules.shortAddress(outcome.expected)}.",
                retryable = true,
                walletSessionOccurred = true,
            )

            is SignOutcome.Refused -> SubmitSignOutcome.Blocked(
                snapshot = active.snapshot,
                block = SignBlock.VerificationRefused(outcome.code, outcome.message),
                executeCheck = active.executeCheck,
            )

            is SignOutcome.Unsupported -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = outcome.message,
                retryable = false,
                walletSessionOccurred = true,
            )

            is SignOutcome.TimedOut -> if (outcome.requestSent) {
                SubmitSignOutcome.Failed(
                    headline = "Check proposal",
                    message = "The wallet session timed out after receiving the transaction. Check the proposal before signing again.",
                    retryable = true,
                    unsettled = true,
                    walletSessionOccurred = true,
                )
            } else {
                SubmitSignOutcome.Failed(
                    headline = "Not sent",
                    message = "The wallet session timed out before signing.",
                    retryable = true,
                    walletSessionOccurred = true,
                )
            }

            is SignOutcome.Unsettled -> SubmitSignOutcome.Failed(
                headline = "Check proposal",
                message = "${outcome.message} Check the proposal before signing again.",
                retryable = true,
                unsettled = true,
                walletSessionOccurred = true,
            )

            is SignOutcome.Altered -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = outcome.message,
                retryable = false,
                walletSessionOccurred = true,
            )

            SignOutcome.Busy -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "Another wallet session is already open.",
                retryable = true,
                walletSessionOccurred = false,
            )

            SignOutcome.NoWallet -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = "No installed wallet answered.",
                retryable = true,
                walletSessionOccurred = false,
            )

            is SignOutcome.Failed -> SubmitSignOutcome.Failed(
                headline = "Not sent",
                message = outcome.message,
                retryable = true,
                walletSessionOccurred = true,
            )
        }
    }

    private fun verifySignedBytesBeforeSend(
        preparedTx: PreparedTx,
        signer: Address,
        signedBytes: ByteArray,
        expectedSignature: String,
    ): Boolean {
        if (signedBytes.size > MAX_TRANSACTION_BYTES) return false
        val clearedBytes = SignCrypto.decodeCanonicalBase64(preparedTx.txB64) ?: return false
        val cleared = TransactionWire.parse(clearedBytes) ?: return false
        val signed = TransactionWire.parse(signedBytes) ?: return false
        if (!signed.message.contentEquals(cleared.message)) return false
        if (signed.signatures.size != cleared.signatures.size) return false
        val expectedSignerKey = try {
            Base58.address(signer.value)
        } catch (_: Exception) {
            return false
        }
        if (!signed.feePayer.contentEquals(expectedSignerKey)) return false
        signed.signatures.forEachIndexed { index, sig ->
            if (TransactionWire.isEmptySignature(sig)) return false
            val key = if (index == 0) expectedSignerKey else signed.signerKeys[index]
            if (!Ed25519.verify(key, cleared.message, sig)) return false
        }
        return Base58.encode(signed.signatures[0]) == expectedSignature
    }

    private suspend fun confirmAndFinalize(
        active: PreparedSignContext,
        signature: Sig,
        isKeeperExecute: Boolean,
        baseline: SettlementBaseline?,
    ): SubmitSignOutcome {
        val confirmed = try {
            gateway.confirmSignature(signature, active.preparedTx.lastValidBlockHeight)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return SubmitSignOutcome.Failed(
                headline = "Failed",
                message = error.message ?: "Could not confirm the transaction.",
                signature = signature,
                retryable = true,
                unsettled = true,
                walletSessionOccurred = true,
            )
        }

        val status = when (confirmed) {
            is ConfirmResult.Confirmed -> confirmed.status
            is ConfirmResult.Failed -> return SubmitSignOutcome.Failed(
                headline = "Failed",
                message = confirmed.message,
                signature = signature,
                retryable = true,
                walletSessionOccurred = true,
            )
            ConfirmResult.TimedOut -> return SubmitSignOutcome.Failed(
                headline = "Check proposal",
                message = "Confirmation timed out. Check the proposal before trying again.",
                signature = signature,
                retryable = true,
                unsettled = true,
                walletSessionOccurred = true,
            )
        }

        val confirmedAtMs = nowMsProvider()
        val proposalAfter = try {
            when (
                val reread = gateway.readVerifiedProposal(
                    active.snapshot.proposal.multisig,
                    active.snapshot.proposal.index,
                )
            ) {
                is SignReadResult.Success -> reread.snapshot
                else -> null
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }

        val initialSettlement = if (isKeeperExecute) {
            try {
                settlementTracker.checkSettlement(
                    snapshot = active.snapshot,
                    executeSignature = signature,
                    executeSlot = status.slot,
                    baseline = baseline,
                    nowMs = confirmedAtMs,
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }

        return SubmitSignOutcome.Confirmed(
            context = active,
            signature = signature,
            confirmedAtMs = confirmedAtMs,
            confirmedSlot = status.slot,
            proposalAfter = proposalAfter,
            settlementBaseline = baseline,
            initialSettlement = initialSettlement,
        )
    }
}

/**
 * Use-case 3: polls keeper settlement state for executed keeper-venue proposals until a terminal
 * state (`filled`, `refunded`, or non-retryable `failed`) is reached or polling stops.
 */
class TrackSettlementUseCase(
    private val settlementTracker: SettlementTracker,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
    private val pollIntervalMs: Long = 2_000L,
    private val maxPolls: Int = 60,
) {
    suspend fun pollOnce(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
    ): Settlement = settlementTracker.checkSettlement(
        snapshot = snapshot,
        executeSignature = executeSignature,
        executeSlot = executeSlot,
        baseline = baseline,
        nowMs = nowMsProvider(),
    )

    suspend fun track(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
        initial: Settlement?,
        onUpdate: (settlement: Settlement, polling: Boolean) -> Unit,
    ) {
        if (initial != null && isTerminal(initial)) {
            onUpdate(initial, false)
            return
        }
        var latest = initial
        repeat(maxPolls) {
            delay(pollIntervalMs)
            val next = try {
                pollOnce(snapshot, executeSignature, executeSlot, baseline)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                latest
            }
            if (next != null) {
                latest = next
                if (isTerminal(next)) {
                    onUpdate(next, false)
                    return
                }
                onUpdate(next, true)
            }
        }
        latest?.let { onUpdate(it, false) }
    }

    companion object {
        fun isTerminal(settlement: Settlement): Boolean = when (settlement) {
            is SettlementFilled -> true
            is SettlementRefunded -> true
            is SettlementFailed -> !settlement.retryable
            else -> false
        }
    }
}
