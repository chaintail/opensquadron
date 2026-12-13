package com.opensquadron.app.wallet

import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent

internal class VerifiedStatement(val signature: String, val connection: Authorization)

/**
 * Request-local persistence guard for a possible wallet-side broadcast. Captured by the sole
 * signing entry before transport callbacks. It can veto the send and never receives wire bytes.
 */
internal class WalletSendGuard(
    val reserve: (PreparedTx, SignIntent) -> Boolean,
) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<WalletSendGuard>
}

/**
 * The only way from the app to a wallet.
 *
 * - [connect] authorizes the app with a wallet and keeps the account and token.
 * - [sign] is the one signing entry. It takes the contract [PreparedTx] and the [SignIntent] the
 *   screen showed, runs the [verifier] on them with the connected account, and opens the wallet
 *   only when the verifier passes. The wallet receives exactly the bytes the verifier checked.
 *
 * Every [sign] opens its own association and makes one request with one transaction in it: one
 * `signAndSendTransactions` per session, or one `signTransactions` when the wallet reports that
 * feature and the caller asks for [SignRoute.SignOnly]. Requests never overlap; a second call
 * while one is open answers [SignOutcome.Busy].
 */
class WalletBridge(
    private val transport: WalletTransport,
    private val verifier: TransactionVerifier,
    private val store: AuthorizationStore,
    private val identity: AppIdentity = AppIdentity.Ours,
    private val trips: WalletTrips = WalletTrips.None,
    private val timeouts: WalletTimeouts = WalletTimeouts(),
    private val chain: String = SOLANA_MAINNET,
    /** Last opportunity to reject changed chain or UI state after wallet reauthorization. */
    private val beforeRelease: suspend (PreparedTx, SignIntent) -> Boolean = { _, _ -> true },
) {
    private val session = Mutex()

    /** The kept connection, or null before the first [connect] and after [forget]. */
    val authorization: Authorization? get() = store.load()

    /** Member authentication only. It can neither release transaction bytes nor take free-form input. */
    internal suspend fun authenticateAlerts(
        proof: MemberAlertSignIn,
        now: () -> Long = System::currentTimeMillis,
        stillCurrent: suspend () -> Boolean,
    ) = authenticateStatement(proof, MemberPurpose.Alerts, authorization, now, stillCurrent).signature

    internal suspend fun authenticateAgentReview(
        proof: MemberSignIn,
        now: () -> Long = System::currentTimeMillis,
        stillCurrent: suspend () -> Boolean,
    ) = authenticateStatement(proof, MemberPurpose.AgentReview, authorization, now, stillCurrent).signature

    /** A statement can only be issued locally. Distinct purposes cannot be substituted for one another. */
    internal suspend fun authenticateStatement(
        proof: WalletStatement,
        expected: MemberPurpose?,
        reviewed: Authorization?,
        now: () -> Long,
        stillCurrent: suspend () -> Boolean,
    ): VerifiedStatement {
        currentCoroutineContext().ensureActive()
        val kept = reviewed ?: throw WalletFailure.NotAuthorized()
        if ((proof as? MemberSignIn)?.purpose != expected || kept != authorization || kept.authToken.isBlank() ||
            (expected == null && kept.walletPackage.isNullOrBlank()) ||
            identity != AppIdentity.Ours || identity.uri != MemberSignIn.APP || chain != SOLANA_MAINNET ||
            !proof.matches(kept.account) || !proof.claim(now()) || !session.tryLock()
        ) throw WalletFailure.NotAuthorized()
        trips.begin()
        try {
            suspend fun validateReview() {
                currentCoroutineContext().ensureActive()
                if (!stillCurrent() || store.load() != kept || !proof.fresh(now())) throw WalletFailure.NotAuthorized()
                currentCoroutineContext().ensureActive()
            }
            val checked = withTimeoutOrNull(timeouts.sessionMillis) {
                validateReview()
                val result = transport.associate<VerifiedStatement>(WalletTarget(kept.walletPackage, kept.walletUriBase)) {
                    val channel = this as? StatementChannel ?: throw WalletFailure.NotAuthorized()
                    validateReview()
                    val grant = authorize(identity, chain, kept.authToken)
                    if (grant.accounts.count { it == kept.account } != 1 || grant.authToken.isBlank() ||
                        (expected == null && grant.accounts.firstOrNull() != kept.account)
                    ) throw WalletFailure.NotAuthorized()
                    validateReview()
                    val caps = if (expected == null) capabilities() else kept.capabilities
                    val renewed = kept.copy(authToken = grant.authToken,
                        walletUriBase = grant.walletUriBase ?: kept.walletUriBase, capabilities = caps)
                    validateReview()
                    val signed = channel.prove(proof, kept.account)
                    if (!proof.verify(kept.account, signed)) throw WalletFailure.NotAuthorized()
                    VerifiedStatement(Base58.encode(signed), renewed)
                }
                validateReview()
                result
            } ?: throw WalletFailure.NotAuthorized()
            currentCoroutineContext().ensureActive()
            if (!store.replace(kept, checked.connection)) throw WalletFailure.NotAuthorized()
            return checked
        } finally {
            trips.end()
            session.unlock()
        }
    }

    /** Authorizes the app with [wallet] (the system chooses when null) and keeps the first account it grants. */
    suspend fun connect(wallet: WalletApp?, stillCurrent: suspend () -> Boolean = { true }): ConnectOutcome {
        currentCoroutineContext().ensureActive()
        if (!session.tryLock()) return ConnectOutcome.Busy
        trips.begin()
        try {
            val original = store.load()
            val previous = original?.takeIf { wallet == null || it.walletPackage == wallet.packageName }
            if (wallet != null && wallet.packageName.isBlank()) return ConnectOutcome.NoWallet
            if (!stillCurrent()) return ConnectOutcome.Declined
            currentCoroutineContext().ensureActive()
            val target = WalletTarget(wallet?.packageName ?: previous?.walletPackage, previous?.walletUriBase)
            val result: Pair<WalletGrant, WalletCapabilities> = withTimeoutOrNull(timeouts.sessionMillis) {
                transport.associate<Pair<WalletGrant, WalletCapabilities>>(target) {
                    val grant = authorizeOrAsk(this, previous?.authToken, original)
                    currentCoroutineContext().ensureActive()
                    if (grant.authToken.isBlank()) throw WalletFailure.NotAuthorized()
                    grant to capabilities()
                }
            } ?: return ConnectOutcome.TimedOut
            val (grant, capabilities) = result
            val account = grant.accounts.firstOrNull() ?: return ConnectOutcome.Failed("the wallet granted no account")
            val authorization = Authorization(
                walletPackage = target.packageName,
                account = account,
                authToken = grant.authToken,
                walletUriBase = grant.walletUriBase ?: target.uriBase,
                capabilities = capabilities,
            )
            if (!stillCurrent()) return ConnectOutcome.Declined
            currentCoroutineContext().ensureActive()
            if (!store.replace(original, authorization)) return ConnectOutcome.Declined
            return ConnectOutcome.Connected(authorization)
        } catch (failure: WalletFailure) {
            return when (failure) {
                is WalletFailure.Declined, is WalletFailure.NotAuthorized -> ConnectOutcome.Declined
                is WalletFailure.NoWallet -> ConnectOutcome.NoWallet
                else -> ConnectOutcome.Failed(failure.message ?: "the wallet failed")
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return ConnectOutcome.Failed(error.message ?: error.javaClass.simpleName)
        } finally {
            trips.end()
            session.unlock()
        }
    }

    /**
     * Signs [prepared] after the verifier passes it for [intent] and the connected account.
     * Defaults to [SignRoute.SignOnly], and unconditionally clamps [SignAction.V_approve],
     * [SignAction.V_execute], and [SignAction.V_approveAndExecute] to [SignRoute.SignOnly].
     * Initial verification precedes the wallet association. [beforeRelease] runs after authorization
     * and capabilities, before any transaction bytes leave the handset.
     */
    suspend fun sign(prepared: PreparedTx, intent: SignIntent, route: SignRoute = SignRoute.SignOnly): SignOutcome {
        currentCoroutineContext().ensureActive()
        val sendGuard = currentCoroutineContext()[WalletSendGuard]
        val authorization = store.load() ?: return SignOutcome.NotConnected

        val verdict = try {
            verifier.verify(prepared, authorization.account.address, intent)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return SignOutcome.Refused("malformed", "the check stopped: ${error.message ?: error.javaClass.simpleName}")
        }
        val cleared = when (verdict) {
            is VerifierVerdict.Refuse -> return SignOutcome.Refused(verdict.code, verdict.message)
            is VerifierVerdict.Pass -> verdict.transaction
        }
        if (cleared.size > MAX_TRANSACTION_BYTES) {
            return SignOutcome.Refused("tooLarge", "the transaction is ${cleared.size} bytes; the limit is $MAX_TRANSACTION_BYTES")
        }
        val wire = TransactionWire.parse(cleared)
            ?: return SignOutcome.Refused("malformed", "the transaction does not parse")
        if (!authorization.account.sameKey(wire.feePayer)) {
            return SignOutcome.Refused("wrongFeePayer", "the fee payer is not the connected account")
        }

        currentCoroutineContext().ensureActive()
        if (store.load() != authorization || authorization.authToken.isBlank()) return SignOutcome.NotAuthorized
        if (!session.tryLock()) return SignOutcome.Busy
        trips.begin()
        var requested = false
        var activeGrant = authorization
        try {
            val target = WalletTarget(authorization.walletPackage, authorization.walletUriBase)
            val outcome: SignOutcome? = withTimeoutOrNull(timeouts.sessionMillis) {
                transport.associate<SignOutcome>(target) {
                    val grant = authorizeOrAsk(this, authorization.authToken, authorization)
                    currentCoroutineContext().ensureActive()
                    if (grant.authToken.isBlank()) throw WalletFailure.NotAuthorized()
                    if (grant.accounts.none { it == authorization.account }) {
                        return@associate SignOutcome.OtherAccount(
                            expected = authorization.account.address,
                            granted = grant.accounts.map { it.address },
                        )
                    }
                    val capabilities = capabilities()
                    currentCoroutineContext().ensureActive()
                    val renewed = authorization.copy(
                        authToken = grant.authToken,
                        walletUriBase = grant.walletUriBase ?: authorization.walletUriBase,
                        capabilities = capabilities,
                    )
                    if (!store.replace(authorization, renewed)) return@associate SignOutcome.NotAuthorized
                    activeGrant = renewed
                    if (capabilities.versions.isNotEmpty() && wire.version !in capabilities.versions) {
                        return@associate SignOutcome.Unsupported("the wallet does not take ${wire.version} transactions")
                    }
                    val requestedRoute = if (requiresSignOnly(intent.action)) SignRoute.SignOnly else route
                    val effectiveRoute = when (requestedRoute) {
                        SignRoute.SignOnly -> {
                            if (!capabilities.signTransactions) {
                                return@associate SignOutcome.Unsupported(
                                    message = "This wallet cannot sign without sending. Use another wallet.",
                                    signOnlyUnavailable = true,
                                )
                            }
                            SignRoute.SignOnly
                        }
                        SignRoute.PreferSignOnly -> {
                            if (capabilities.signTransactions) SignRoute.SignOnly else SignRoute.SignAndSend
                        }
                        SignRoute.SignAndSend -> SignRoute.SignAndSend
                    }
                    val current = try {
                        beforeRelease(prepared, intent)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        false
                    }
                    if (!current) return@associate SignOutcome.Refused(
                        "declarationMismatch", "The review changed before the wallet signing request.",
                    )
                    if (store.load() != renewed) return@associate SignOutcome.NotAuthorized
                    currentCoroutineContext().ensureActive()
                    if (effectiveRoute == SignRoute.SignAndSend) {
                        val reserved = try {
                            sendGuard?.reserve?.invoke(prepared, intent) ?: true
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            false
                        }
                        if (!reserved) return@associate SignOutcome.Refused(
                            "sendStateUnavailable", "Could not record the wallet handoff on this device.",
                        )
                        if (store.load() != renewed) return@associate SignOutcome.NotAuthorized
                        currentCoroutineContext().ensureActive()
                    }
                    val release: Release = ClearedRelease(cleared, wire.version)
                    requested = true
                    when (effectiveRoute) {
                        SignRoute.SignAndSend -> {
                            val signature = signAndSend(release)
                            if (signature.size == 64 &&
                                !TransactionWire.isEmptySignature(signature) &&
                                Ed25519.verify(authorization.account.publicKey, wire.message, signature)
                            ) {
                                SignOutcome.Sent(Base58.encode(signature))
                            } else {
                                store.replace(activeGrant, null)
                                SignOutcome.Unsettled(
                                    message = "the wallet returned a signature that does not verify against the cleared transaction",
                                    retryable = false,
                                )
                            }
                        }
                        SignRoute.SignOnly -> {
                            val signed = signTransactions(release)
                            currentCoroutineContext().ensureActive()
                            if (store.load() != activeGrant) SignOutcome.NotAuthorized
                            else checkSigned(signed, wire, authorization.account)
                        }
                        SignRoute.PreferSignOnly -> error("unreachable")
                    }
                }
            }
            currentCoroutineContext().ensureActive()
            return outcome ?: SignOutcome.TimedOut(requestSent = requested)
        } catch (failure: WalletFailure) {
            return when (failure) {
                is WalletFailure.Declined -> SignOutcome.Declined
                is WalletFailure.NotAuthorized -> {
                    store.replace(activeGrant, null)
                    SignOutcome.NotAuthorized
                }
                is WalletFailure.NoWallet -> SignOutcome.NoWallet
                is WalletFailure.NotSubmitted -> SignOutcome.Unsettled(failure.message ?: "the wallet signed but did not submit")
                is WalletFailure.InvalidPayload -> SignOutcome.Failed(failure.message ?: "the wallet rejected the transaction")
                is WalletFailure.TooManyPayloads -> SignOutcome.Unsupported(failure.message ?: "the wallet takes fewer transactions")
                is WalletFailure.Other ->
                    if (requested) SignOutcome.Unsettled(failure.message ?: "the wallet failed after the request")
                    else SignOutcome.Failed(failure.message ?: "the wallet failed")
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            val detail = error.message ?: error.javaClass.simpleName
            return if (requested) SignOutcome.Unsettled(detail) else SignOutcome.Failed(detail)
        } finally {
            trips.end()
            session.unlock()
        }
    }

    private fun requiresSignOnly(action: SignAction): Boolean =
        action == SignAction.V_approve ||
            action == SignAction.V_execute ||
            action == SignAction.V_approveAndExecute

    /** Forgets the kept connection on this phone. The wallet keeps its own record until it revokes it. */
    fun forget() = synchronized(AuthorizationStore::class.java) { store.clear() }

    /**
     * `authorize` with the kept token; when the wallet no longer accepts that token, asks again
     * without it in the same association, as Mobile Wallet Adapter prescribes.
     */
    private suspend fun authorizeOrAsk(channel: WalletChannel, token: String?, kept: Authorization?): WalletGrant {
        currentCoroutineContext().ensureActive()
        if (store.load() != kept) throw WalletFailure.NotAuthorized()
        if (token == null) return channel.authorize(identity, chain, null)
        return try {
            channel.authorize(identity, chain, token)
        } catch (stale: WalletFailure.NotAuthorized) {
            currentCoroutineContext().ensureActive()
            if (store.load() != kept) throw WalletFailure.NotAuthorized()
            channel.authorize(identity, chain, null)
        }
    }

    /**
     * A transaction back from `signTransactions` must carry the cleared message unchanged, the exact
     * expected signature slots, any preserved pre-existing signatures, and cryptographically valid
     * Ed25519 signatures for every required signer (with slot 0 matching [expectedSigner]).
     */
    private fun checkSigned(
        signed: ByteArray,
        cleared: TransactionWire.Parsed,
        expectedSigner: WalletAccount,
    ): SignOutcome {
        if (signed.size > MAX_TRANSACTION_BYTES) {
            return SignOutcome.Altered("the wallet returned a transaction exceeding $MAX_TRANSACTION_BYTES bytes")
        }
        val back = TransactionWire.parse(signed)
            ?: return SignOutcome.Altered("the wallet returned bytes that do not parse")
        if (!back.message.contentEquals(cleared.message)) {
            return SignOutcome.Altered("the wallet changed the transaction message")
        }
        if (back.signatures.size != cleared.signatures.size) {
            return SignOutcome.Altered("the wallet changed the signature count")
        }
        if (!expectedSigner.sameKey(back.feePayer)) {
            return SignOutcome.Altered("the wallet changed the fee payer")
        }
        cleared.signatures.forEachIndexed { index, before ->
            if (!TransactionWire.isEmptySignature(before) && !before.contentEquals(back.signatures[index])) {
                return SignOutcome.Altered("the wallet replaced an existing signature")
            }
        }
        back.signatures.forEachIndexed { index, sig ->
            if (TransactionWire.isEmptySignature(sig)) {
                return SignOutcome.Altered("the wallet returned the transaction without our signature")
            }
            val signerKey = if (index == 0) expectedSigner.publicKey else back.signerKeys[index]
            if (!Ed25519.verify(signerKey, cleared.message, sig)) {
                return SignOutcome.Altered("the wallet returned a signature that does not verify against the cleared transaction")
            }
        }
        return SignOutcome.Signed(signed, Base58.encode(back.signatures[0]))
    }
}

/** The only [Release] there is: created by [WalletBridge.sign] after the verifier passed. */
private class ClearedRelease(bytes: ByteArray, override val version: TxVersion) : Release {
    private val bytes: ByteArray = bytes.copyOf()
    override fun transaction(): ByteArray = bytes.copyOf()
}

/** What [WalletBridge.connect] ended in. */
sealed interface ConnectOutcome {
    data class Connected(val authorization: Authorization) : ConnectOutcome
    data object Declined : ConnectOutcome
    data object NoWallet : ConnectOutcome
    data object TimedOut : ConnectOutcome
    data object Busy : ConnectOutcome
    data class Failed(val message: String) : ConnectOutcome
}

/** What [WalletBridge.sign] ended in. */
sealed interface SignOutcome {
    /** The wallet signed and submitted. [signature] is the transaction signature in base58; confirm it through the app's RPC. */
    data class Sent(val signature: String) : SignOutcome

    /** The wallet signed and returned the transaction unchanged apart from our signature; the app submits it. */
    class Signed(transaction: ByteArray, val signature: String) : SignOutcome {
        private val bytes: ByteArray = transaction.copyOf()
        fun transaction(): ByteArray = bytes.copyOf()
    }

    /** A local check refused before any signing request was sent. [code] is a contract `TxRefusalCode`. */
    data class Refused(val code: String, val message: String) : SignOutcome

    /** No wallet is connected. */
    data object NotConnected : SignOutcome

    /** The wallet withdrew its authorization; the kept connection is forgotten. Connect again. */
    data object NotAuthorized : SignOutcome

    /** The wallet authorized other accounts than the one the transaction was built for. Nothing was signed. */
    data class OtherAccount(val expected: String, val granted: List<String>) : SignOutcome

    /** The person declined in the wallet. Nothing was signed. */
    data object Declined : SignOutcome

    /** The wallet cannot take this request as asked. Nothing was signed. */
    data class Unsupported(
        val message: String,
        val signOnlyUnavailable: Boolean = false,
    ) : SignOutcome

    /**
     * The session ran out of time. When [requestSent] is false, nothing was signed. When it is
     * true, the wallet may have signed and submitted: read the proposal from chain before signing again.
     */
    data class TimedOut(val requestSent: Boolean) : SignOutcome

    /** The request reached the wallet and the answer does not say whether it was submitted. Read the proposal from chain before signing again. */
    data class Unsettled(
        val message: String,
        val retryable: Boolean = true,
    ) : SignOutcome

    /** `signTransactions` returned something other than the cleared transaction with our signature. Never submit it. */
    data class Altered(val message: String) : SignOutcome

    /** Another wallet session is open. */
    data object Busy : SignOutcome

    /** No installed wallet answered. */
    data object NoWallet : SignOutcome

    /** The wallet failed before the request; nothing was signed. */
    data class Failed(val message: String) : SignOutcome
}
