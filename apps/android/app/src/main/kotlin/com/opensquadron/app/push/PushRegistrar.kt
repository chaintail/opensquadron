package com.opensquadron.app.push

import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DeviceRegistration
import opensquadron.chaincore.model.NotificationChannel
import opensquadron.chaincore.model.PushType
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore

/** Persisted record of a server device registration (`POST /v1/devices` -> `id`). */
data class StoredDeviceRegistration(
    val id: String,
    val multisig: Address,
    val token: String,
    val events: List<PushType>,
)

/** Keeps server-assigned device ids across restarts so disconnect/unsubscribe can call `DELETE /v1/devices/:id`. */
class PushDeviceStore(private val store: LinkKeyValueStore) {
    @Synchronized
    fun all(): Map<Address, StoredDeviceRegistration> {
        val raw = store.getString(KEY)?.takeIf { it.isNotBlank() } ?: return emptyMap()
        val array = runCatching { ContractJson.codec.parseToJsonElement(raw).jsonArray }.getOrNull()
            ?: return emptyMap()
        val result = LinkedHashMap<Address, StoredDeviceRegistration>()
        for (item in array) {
            val obj = runCatching { item.jsonObject }.getOrNull() ?: continue
            val id = obj["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: continue
            val multisig = obj["multisig"]?.jsonPrimitive?.contentOrNull?.let(AppLinks::parseAddress) ?: continue
            val token = obj["token"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: continue
            val events = obj["events"]?.jsonArray
                ?.mapNotNull { parsePushType(it.jsonPrimitive.contentOrNull) }
                ?: emptyList()
            result[multisig] = StoredDeviceRegistration(id, multisig, token, events)
        }
        return result
    }

    @Synchronized
    fun put(entry: StoredDeviceRegistration) {
        val updated = LinkedHashMap(all())
        updated[entry.multisig] = entry
        write(updated.values)
    }

    @Synchronized
    fun remove(multisig: Address) {
        val updated = LinkedHashMap(all())
        if (updated.remove(multisig) != null) write(updated.values)
    }

    @Synchronized
    fun clear() {
        store.remove(KEY)
    }

    private fun write(entries: Collection<StoredDeviceRegistration>) {
        if (entries.isEmpty()) {
            store.remove(KEY)
            return
        }
        val array = JsonArray(
            entries.map { entry ->
                buildJsonObject {
                    put("id", JsonPrimitive(entry.id))
                    put("multisig", JsonPrimitive(entry.multisig.value))
                    put("token", JsonPrimitive(entry.token))
                    put("events", JsonArray(entry.events.map { JsonPrimitive(it.wireName()) }))
                }
            },
        )
        store.putString(KEY, array.toString())
    }

    private companion object {
        const val KEY = "push.devices.v1"
    }
}

/**
 * Keeps the server updated with this phone's FCM push token and per-squadron event subscriptions
 * through `POST /v1/devices` and `DELETE /v1/devices/:id`.
 *
 * Registration runs single-flight: one coroutine job at a time, never cancelled while a request is
 * out. A trigger arriving mid-flight schedules one follow-up pass once the current call finishes.
 * Log-outs run ahead of new registrations on the same serialized job and cut short any retry
 * backoff. When [tokenSource] returns null (push off / no `google-services.json`), every operation
 * no-ops cleanly.
 */
class PushRegistrar(
    private val endpoint: DeviceEndpoint,
    private val scope: CoroutineScope,
    private val tokenSource: PushTokenSource,
    private val sessionProvider: () -> PushSession?,
    private val deviceStore: PushDeviceStore = PushDeviceStore(InMemoryLinkStore()),
    private val delays: List<Long> = DEFAULT_DELAYS,
) {
    private data class SyncedSignature(
        val sessionToken: String,
        val pushToken: String,
        val events: List<PushType>,
    )

    private data class Logout(
        val session: PushSession?,
        val done: CompletableDeferred<Unit>,
    )

    @Volatile private var token: String? = null

    private val lock = Any()
    private var job: Job? = null
    private var again = false
    private val logOuts = mutableListOf<Logout>()
    private var stops = 0
    private val stopSignal = Channel<Unit>(Channel.CONFLATED)
    private var desired: Map<Address, List<PushType>> = emptyMap()
    private val synced = LinkedHashMap<Address, SyncedSignature>()

    /** Firebase handed out a refreshed FCM registration token. */
    fun tokenChanged(newToken: String) {
        if (newToken.isBlank()) return
        token = newToken
        sync()
    }

    /** Updates desired event subscriptions per squadron and reconciles with the server. */
    fun subscriptionsChanged(subscriptions: Map<Address, List<PushType>>): Job {
        val normalized = LinkedHashMap<Address, List<PushType>>()
        for ((multisig, events) in subscriptions) {
            normalized[multisig] = events.distinct().sortedBy { it.wireName() }
        }
        synchronized(lock) {
            desired = normalized
            again = true
            return worker()
        }
    }

    /** The member session changed: signed in syncs, signed out halts pending retries. */
    fun sessionChanged(loggedIn: Boolean) {
        if (loggedIn) sync() else stop()
    }

    /** Schedules a single-flight reconciliation pass and returns the active worker job. */
    fun sync(): Job = synchronized(lock) {
        again = true
        worker()
    }

    internal fun currentSession(): PushSession? = sessionProvider()

    /**
     * Called before closing the server session: stops pending retries, waits for any in-flight
     * register to settle, and best-effort deletes every registered device row while [session] is
     * still valid. Never throws.
     */
    suspend fun loggedOut(session: PushSession? = currentSession()) {
        val done = CompletableDeferred<Unit>()
        synchronized(lock) {
            logOuts += Logout(session, done)
            worker()
        }
        stop()
        done.await()
    }

    private fun stop() {
        synchronized(lock) {
            again = false
            stops++
        }
        stopSignal.trySend(Unit)
    }

    private fun worker(): Job {
        job?.let { return it }
        val next = scope.launch(start = CoroutineStart.LAZY) { work() }
        job = next
        next.invokeOnCompletion { ended(next) }
        next.start()
        return next
    }

    private suspend fun work() {
        while (true) {
            var stopsAtPick = 0
            val owed: List<Logout>? = synchronized(lock) {
                stopsAtPick = stops
                when {
                    logOuts.isNotEmpty() -> logOuts.toList().also { logOuts.clear() }
                    again -> {
                        again = false
                        null
                    }
                    else -> {
                        job = null
                        return
                    }
                }
            }
            if (owed == null) {
                reconcile(stopsAtPick)
            } else {
                owed.forEach { logout ->
                    try {
                        unregisterAll(logout.session)
                    } finally {
                        logout.done.complete(Unit)
                    }
                }
            }
        }
    }

    private fun ended(finished: Job) {
        val owed = synchronized(lock) {
            if (job !== finished) return
            job = null
            again = false
            logOuts.toList().also { logOuts.clear() }
        }
        owed.forEach { it.done.complete(Unit) }
    }

    private suspend fun reconcile(stopsAtStart: Int) {
        val session = sessionProvider() ?: return
        val pushToken = currentToken() ?: return
        val targetMap = synchronized(lock) { LinkedHashMap(desired) }
        val existing = deviceStore.all()

        // Remove devices for squadrons no longer desired or with an empty event set.
        for ((multisig, record) in existing) {
            val wantedEvents = targetMap[multisig]
            if (wantedEvents.isNullOrEmpty()) {
                deleteBestEffort(record, session)
                synchronized(lock) { synced.remove(multisig) }
            }
        }

        for ((multisig, events) in targetMap) {
            if (events.isEmpty()) continue
            val signature = SyncedSignature(session.token, pushToken, events)
            val alreadySynced = synchronized(lock) { synced[multisig] == signature }
            if (alreadySynced) continue

            val ok = registerOne(multisig, pushToken, events, session, stopsAtStart)
            if (ok) {
                synchronized(lock) { synced[multisig] = signature }
            }
            if (aborted(stopsAtStart, session.token, pushToken)) return
        }
    }

    private suspend fun registerOne(
        multisig: Address,
        pushToken: String,
        events: List<PushType>,
        session: PushSession,
        stopsAtStart: Int,
    ): Boolean {
        val request = DeviceRegistration(
            multisig = multisig,
            channel = NotificationChannel.V_fcm,
            target = pushToken,
            events = events,
        )
        for (attempt in 0..delays.size) {
            try {
                val registered = endpoint.registerDevice(request, session)
                deviceStore.put(
                    StoredDeviceRegistration(
                        id = registered.id,
                        multisig = multisig,
                        token = pushToken,
                        events = events,
                    ),
                )
                return true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: PushApiException) {
                if (!retryable(error)) return false
            } catch (_: Exception) {
                // Unexpected I/O error: retry with backoff.
            }
            if (attempt < delays.size) {
                backoff(delays[attempt], stopsAtStart)
                if (aborted(stopsAtStart, session.token, pushToken)) return false
            }
        }
        return false
    }

    private fun aborted(stopsAtStart: Int, sessionToken: String, pushToken: String): Boolean =
        synchronized(lock) { stops } != stopsAtStart ||
            sessionProvider()?.token != sessionToken ||
            token != pushToken

    private suspend fun backoff(ms: Long, stopsAtStart: Int) {
        withTimeoutOrNull(ms) {
            while (synchronized(lock) { stops } == stopsAtStart) {
                stopSignal.receive()
            }
        }
    }

    private suspend fun unregisterAll(session: PushSession?) {
        if (session == null) return
        synchronized(lock) {
            synced.entries.removeAll { it.value.sessionToken == session.token }
        }
        val records = deviceStore.all().values.toList()
        for (record in records) {
            deleteBestEffort(record, session)
        }
    }

    private suspend fun deleteBestEffort(record: StoredDeviceRegistration, session: PushSession) {
        try {
            endpoint.unregisterDevice(record.id, session)
            deviceStore.remove(record.multisig)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: PushApiException) {
            if (error.status == 404) deviceStore.remove(record.multisig)
        } catch (_: Exception) {
            // Best effort: the server expires or cleans up unreachable devices.
        }
    }

    private suspend fun currentToken(): String? = token ?: try {
        tokenSource.token()?.takeIf { it.isNotBlank() }?.also { token = it }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    companion object {
        /** 2 s doubling to a 5 min cap: eight retries, about 13 minutes total. */
        val DEFAULT_DELAYS: List<Long> = listOf(
            2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 64_000L, 128_000L, 300_000L,
        )

        /** Transient transport, timeout, rate-limit, or server errors may succeed on retry. */
        fun retryable(error: PushApiException): Boolean =
            error.status == 0 || error.status == 408 || error.status == 429 || error.status >= 500 || error.retryable
    }
}

/** Bounds push unregistration before always closing the member session. */
suspend fun closeServerSession(
    push: PushRegistrar,
    session: PushSession? = push.currentSession(),
    closeSession: suspend (PushSession?) -> Unit,
) {
    try {
        withTimeoutOrNull(5_000L) { push.loggedOut(session) }
    } finally {
        closeSession(session)
    }
}
