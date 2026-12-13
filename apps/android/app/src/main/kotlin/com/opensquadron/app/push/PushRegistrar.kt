package com.opensquadron.app.push

import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.wallet.MemberAlertSignIn
import com.opensquadron.app.wallet.MemberPurpose
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import opensquadron.chaincore.model.PushType

internal fun interface AlertSigner {
    suspend fun sign(proof: MemberAlertSignIn, valid: suspend () -> Boolean): String
}

internal fun interface AlertVerifier {
    suspend fun verify(scope: AlertScope, requireMember: Boolean, index: String?)
}

internal data class AlertState(
    val scope: AlertScope? = null,
    val registration: AlertRegistration = AlertRegistration(),
    val confirmed: Boolean = false,
    val busy: Boolean = false,
    val problem: AlertFailure? = null,
)

internal class AlertReview(
    val scope: AlertScope,
    val proof: MemberAlertSignIn,
    val events: Set<PushType>,
    val project: String?,
    val revision: Long,
)

/** Serializes writes and binds every asynchronous return to the wallet and both RPCs in review. */
internal class PushRegistrar(
    private val active: () -> AlertScope?,
    private val trusted: () -> Boolean,
    private val project: () -> String?,
    private val allowed: () -> Boolean,
    private val journal: AlertJournal,
    private val token: PushTokenSource,
    private val signer: AlertSigner,
    private val verifier: AlertVerifier,
    private val api: DeviceEndpoint,
    private val clearNotifications: () -> Unit = {},
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val writer = Mutex()
    private val revision = AtomicLong()
    private val mutable = MutableStateFlow(AlertState())
    val state = mutable.asStateFlow()
    @Volatile private var session: PushSession? = null
    @Volatile private var latestHash: String? = null

    fun invalidate() {
        revision.incrementAndGet()
        session = null
        mutable.value = AlertState()
    }

    fun review(scope: AlertScope, events: Set<PushType>): AlertReview {
        require(active() == scope && trusted() && (events.isEmpty() || project() != null))
        val proof = MemberAlertSignIn.create(scope.member.value, scope.multisig.value, MemberAlertSignIn.API, now())
        return AlertReview(scope, proof, events.toSet(), project(), revision.get())
    }

    private fun live(scope: AlertScope, stamp: Long) = trusted() && revision.get() == stamp && active() == scope

    private fun checkScope(scope: AlertScope, stamp: Long) {
        if (!live(scope, stamp)) {
            session = null
            throw AlertException(AlertFailure.Interrupted)
        }
    }

    private suspend fun <T> attempt(problem: AlertFailure, block: suspend () -> T): T = try {
        block()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (specific: AlertException) {
        throw specific
    } catch (_: Exception) {
        throw AlertException(problem)
    }

    private fun save(scope: AlertScope, record: AlertRegistration) {
        try { journal.write(scope, record) } catch (_: Exception) { throw AlertException(AlertFailure.Local) }
    }

    private fun publish(scope: AlertScope, busy: Boolean, problem: AlertFailure? = null) {
        mutable.value = try {
            val record = journal.read(scope)
            AlertState(scope, record, record.current(project(), latestHash), busy, problem)
        } catch (_: Exception) {
            AlertState(scope, problem = AlertFailure.Local)
        }
    }

    private suspend fun change(scope: AlertScope, stamp: Long, block: suspend (AlertRegistration) -> Unit) =
        writer.withLock {
            if (!live(scope, stamp)) return@withLock
            publish(scope, busy = true)
            var problem: AlertFailure? = null
            try {
                val record = attempt(AlertFailure.Local) { journal.read(scope) }
                attempt(AlertFailure.Network) { block(record) }
            } catch (failure: AlertException) {
                problem = failure.reason
                if (problem == AlertFailure.Expired || problem == AlertFailure.Interrupted) session = null
            } finally {
                if (live(scope, stamp)) publish(scope, busy = false, problem = problem)
                else invalidate()
            }
        }

    /** Stop showing immediately, even if the server is offline or the member has left. */
    suspend fun stop(scope: AlertScope) = change(scope, revision.get()) { record ->
        val paused = record.copy(desired = emptySet())
        save(scope, paused)
        clearNotifications()
        if (paused.removing) synchronize(scope, revision.get(), paused)
    }

    /** This is the only method that can open the wallet. Call it from the explicit review hold. */
    suspend fun confirm(review: AlertReview) {
        val scope = review.scope
        val stamp = review.revision
        change(scope, stamp) { previous ->
            if (review.proof.purpose != MemberPurpose.Alerts) throw AlertException(AlertFailure.Interrupted)
            val adding = review.events.isNotEmpty()
            if (!adding && !previous.removing) throw AlertException(AlertFailure.Interrupted)
            if (adding && (!allowed() || project() == null || project() != review.project)) {
                throw AlertException(AlertFailure.Permission)
            }
            suspend fun verified(): Boolean {
                checkScope(scope, stamp)
                attempt(AlertFailure.Membership) { verifier.verify(scope, adding, null) }
                return live(scope, stamp) && review.proof.fresh(now()) &&
                    (!adding || (allowed() && project() == review.project))
            }
            if (!verified()) throw AlertException(AlertFailure.Expired)
            val signature = attempt(AlertFailure.Wallet) {
                signer.sign(review.proof) { live(scope, stamp) && review.proof.fresh(now()) &&
                    (!adding || (allowed() && project() == review.project)) }
            }
            if (!verified()) throw AlertException(AlertFailure.Expired)
            val identity = api.session(scope, review.proof, signature)
            checkScope(scope, stamp)
            if (identity.scope != scope || identity.purpose != MemberPurpose.Alerts ||
                !identity.validAt(now()) || identity.expiresAt > review.proof.expiresAt
            ) {
                throw AlertException(AlertFailure.Expired)
            }
            session = identity
            val next = if (adding) previous.copy(project = requireNotNull(review.project), desired = review.events)
                else previous
            save(scope, next)
            synchronize(scope, stamp, next, renew = adding)
        }
    }

    /** Resume only previously authorized work. No permission request or silent signature. */
    suspend fun resume() {
        val current = active()
        if (state.value.scope != current || !trusted()) {
            if (state.value.scope != null) clearNotifications()
            invalidate()
        }
        if (current == null || !trusted()) return
        val stamp = revision.get()
        change(current, stamp) { record ->
            if (record.removing || record.desired.isNotEmpty()) synchronize(current, stamp, record)
        }
    }

    fun tokenChanged(value: String) {
        if (validToken(value)) latestHash = digest(value)
    }

    private fun validToken(value: String) = value.length in 1..4096 && value.all { it.code in 33..126 }

    private suspend fun synchronize(scope: AlertScope, stamp: Long, initial: AlertRegistration, renew: Boolean = false) {
        var record = initial
        fun credential(): PushSession {
            checkScope(scope, stamp)
            return session?.takeIf { it.scope == scope && it.purpose == MemberPurpose.Alerts && it.validAt(now()) }
                ?: throw AlertException(AlertFailure.Expired)
        }
        checkScope(scope, stamp)
        if (session?.let { !it.validAt(now()) || it.scope != scope || it.purpose != MemberPurpose.Alerts } == true) session = null
        var keep: String? = null
        if (record.desired.isNotEmpty()) {
            if (project() != record.project) throw AlertException(AlertFailure.Expired)
            if (!allowed()) throw AlertException(AlertFailure.Permission)
            val target = attempt(AlertFailure.Device) {
                requireNotNull(withTimeoutOrNull(15_000L) { token.token() }?.takeIf(::validToken))
            }
            val hash = digest(target)
            latestHash = hash
            keep = hash
            val existing = record.targets[hash]
            if (renew || existing?.id == null || existing.events != record.desired) {
                val auth = credential()
                attempt(AlertFailure.Membership) { verifier.verify(scope, true, null) }
                checkScope(scope, stamp)
                if (!allowed() || project() != record.project) throw AlertException(AlertFailure.Permission)
                // Commit recovery material before sending. A response lost during rotation remains removable.
                record = record.copy(targets = record.targets + (hash to AlertTarget(existing?.id, emptySet())))
                save(scope, record)
                val id = api.register(auth, target, record.desired)
                checkScope(scope, stamp)
                record = record.copy(targets = record.targets + (hash to AlertTarget(id, record.desired)))
                save(scope, record)
            }
        }
        for ((hash, target) in record.targets) {
            if (hash == keep) continue
            api.remove(credential(), hash, target.id)
            checkScope(scope, stamp)
            record = record.copy(targets = record.targets - hash)
            save(scope, record)
        }
    }

    /** Cold service starts re-read the connected wallet. A stale journal cannot sign a member in. */
    fun recipient(): PushRecipient? = runCatching {
        if (!trusted() || !allowed()) return null
        val scope = active() ?: return null
        val events = journal.read(scope).permitted(project())
        if (events.isEmpty()) return null
        PushRecipient(scope.member, setOf(scope.multisig), events)
    }.getOrNull()

    suspend fun destination(tap: MemberTap): AppLink? {
        val stamp = revision.get()
        val scope = active() ?: return null
        fun permitted(): Boolean {
            val recipient = recipient() ?: return false
            return live(scope, stamp) && recipient.member == tap.member && tap.message.multisig in recipient.squadrons &&
                tap.message.type in recipient.events
        }
        if (!permitted()) return null
        try { verifier.verify(scope, true, tap.message.index?.value) }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { return null }
        return tap.message.link.takeIf { permitted() }
    }
}
