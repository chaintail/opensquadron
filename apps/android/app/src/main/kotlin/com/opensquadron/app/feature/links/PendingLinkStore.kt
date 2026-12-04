package com.opensquadron.app.feature.links

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import opensquadron.chaincore.model.ContractJson

/** Minimal string key-value store shared by pending links and push metadata. */
interface LinkKeyValueStore {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun remove(key: String)
}

/** In-memory store for tests and ephemeral process state. */
class InMemoryLinkStore : LinkKeyValueStore {
    private val map = LinkedHashMap<String, String>()

    @Synchronized
    override fun getString(key: String): String? = map[key]

    @Synchronized
    override fun putString(key: String, value: String) {
        map[key] = value
    }

    @Synchronized
    override fun remove(key: String) {
        map.remove(key)
    }
}

/**
 * Device-local private preferences store (app backup is disabled in the manifest).
 * Holds non-secret routing and notification preferences only.
 */
class PreferencesLinkStore(
    context: Context,
    fileName: String = DEFAULT_FILE,
) : LinkKeyValueStore {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(fileName, Context.MODE_PRIVATE)

    override fun getString(key: String): String? = prefs.getString(key, null)

    override fun putString(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }

    override fun remove(key: String) {
        prefs.edit().remove(key).apply()
    }

    companion object {
        const val DEFAULT_FILE = "opensquadron.links"
    }
}

/** Origin of a queued navigation destination. */
enum class LinkSource {
    AppLink,
    Push,
}

/** A validated deep-link or push destination awaiting navigation (for example across app-lock unlock). */
data class PendingLink(
    val link: AppLink,
    val source: LinkSource,
    val receivedAt: Long,
)

/**
 * Holds a tapped deep link or push destination until the shell is unlocked and ready to navigate.
 *
 * Unlike referral codes, navigation links use latest-wins semantics: tapping a newer notification
 * or link replaces an older unconsumed destination. Stale records past [ttlMs] or damaged JSON
 * records are dropped on read.
 */
class PendingLinkStore(
    private val store: LinkKeyValueStore,
    private val now: () -> Long = System::currentTimeMillis,
    private val ttlMs: Long = DEFAULT_TTL_MS,
) {
    private val _pending = MutableStateFlow<PendingLink?>(null)

    /** Latest unconsumed destination, or null once consumed or cleared. */
    val pending: StateFlow<PendingLink?> = _pending.asStateFlow()

    init {
        _pending.value = readPersisted()
    }

    /** Records [link] as the next destination to open. */
    @Synchronized
    fun offer(link: AppLink, source: LinkSource): PendingLink {
        val entry = PendingLink(link = link, source = source, receivedAt = now())
        writePersisted(entry)
        _pending.value = entry
        return entry
    }

    /** Returns the waiting destination if present and unexpired, or null otherwise. */
    @Synchronized
    fun current(): PendingLink? {
        val entry = readPersisted()
        if (_pending.value != entry) _pending.value = entry
        return entry
    }

    /** Atomically returns and clears the waiting destination so it navigates at most once. */
    @Synchronized
    fun consume(): PendingLink? {
        val entry = readPersisted()
        clear()
        return entry
    }

    /** Drops any waiting destination. */
    @Synchronized
    fun clear() {
        store.remove(KEY)
        _pending.value = null
    }

    /**
     * Captures a link from [intent] before lock/session gates run. Ignores Recents replays and
     * clears `intent.data` after capture so configuration changes do not replay the same link.
     */
    fun receive(
        intent: Intent?,
        allowedHosts: Set<String> = AppLinks.defaultHosts(),
    ): PendingLink? {
        val link = AppLinks.parse(intent, allowedHosts) ?: return null
        val offered = offer(link, LinkSource.AppLink)
        runCatching { intent?.data = null }
        return offered
    }

    private fun writePersisted(entry: PendingLink) {
        val payload = buildJsonObject {
            put("uri", JsonPrimitive(entry.link.appUri))
            put("source", JsonPrimitive(entry.source.name))
            put("receivedAt", JsonPrimitive(entry.receivedAt))
        }
        store.putString(KEY, payload.toString())
    }

    private fun readPersisted(): PendingLink? {
        val raw = store.getString(KEY)?.takeIf { it.isNotBlank() } ?: return null
        val obj: JsonObject = runCatching {
            ContractJson.codec.parseToJsonElement(raw).jsonObject
        }.getOrNull() ?: run {
            store.remove(KEY)
            return null
        }
        val uri = obj["uri"]?.jsonPrimitive?.contentOrNull
        val sourceName = obj["source"]?.jsonPrimitive?.contentOrNull
        val receivedAt = obj["receivedAt"]?.jsonPrimitive?.longOrNull
        val link = AppLinks.parse(Intent.ACTION_VIEW, uri)
        val source = sourceName?.let { name -> LinkSource.entries.firstOrNull { it.name == name } }
        if (link == null || source == null || receivedAt == null) {
            store.remove(KEY)
            return null
        }
        if (now() - receivedAt > ttlMs) {
            store.remove(KEY)
            return null
        }
        return PendingLink(link = link, source = source, receivedAt = receivedAt)
    }

    companion object {
        const val KEY = "pendingLink.v1"

        /** Links older than 15 minutes are dropped rather than surprising the user later. */
        const val DEFAULT_TTL_MS = 15L * 60L * 1000L
    }
}
