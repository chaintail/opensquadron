package com.opensquadron.app.push

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.PushType
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.links.LinkKeyValueStore

/** Active recipient allowed to see remote push notifications on this phone right now. */
data class PushRecipient(
    val member: Address,
    val squadrons: Set<Address>,
    val events: Set<PushType>,
)

/**
 * Persists the signed-in member's push scope so a message delivered during a cold start (when
 * Firebase starts the process before UI state restores) is still gated against the active member,
 * subscribed squadrons, and enabled events. Cleared on disconnect / sign-out.
 */
class PushScope(
    private val store: LinkKeyValueStore,
    private val activeMember: () -> Address?,
    private val storedSession: () -> String?,
) {
    /** Records the active member's subscribed squadrons and enabled event types. */
    @Synchronized
    fun update(member: Address, squadrons: Set<Address>, events: Set<PushType>) {
        val payload = buildJsonObject {
            put("member", JsonPrimitive(member.value))
            put("squadrons", JsonArray(squadrons.map { JsonPrimitive(it.value) }))
            put("events", JsonArray(events.map { JsonPrimitive(it.wireName()) }))
        }
        store.putString(KEY, payload.toString())
    }

    /** Clears push ownership on sign-out or wallet disconnect so queued pushes are dropped. */
    @Synchronized
    fun signedOut() {
        store.remove(KEY)
    }

    /**
     * Current recipient permitted to display remote pushes, or null when no server session is
     * stored or no member has subscribed.
     */
    @Synchronized
    fun recipient(): PushRecipient? {
        if (storedSession().isNullOrBlank()) return null
        val persisted = readPersisted()
        val liveMember = activeMember()
        val member = liveMember ?: persisted?.member ?: return null
        if (persisted != null && persisted.member != member) {
            // Active wallet switched before the persisted scope updated: allow no stale squadron list.
            return PushRecipient(member = member, squadrons = emptySet(), events = emptySet())
        }
        return PushRecipient(
            member = member,
            squadrons = persisted?.squadrons ?: emptySet(),
            events = persisted?.events ?: emptySet(),
        )
    }

    private fun readPersisted(): PushRecipient? {
        val raw = store.getString(KEY)?.takeIf { it.isNotBlank() } ?: return null
        val obj: JsonObject = runCatching {
            ContractJson.codec.parseToJsonElement(raw).jsonObject
        }.getOrNull() ?: return null
        val member = obj["member"]?.jsonPrimitive?.contentOrNull?.let(AppLinks::parseAddress) ?: return null
        val squadrons = obj["squadrons"]?.jsonArray
            ?.mapNotNull { it.jsonPrimitive.contentOrNull?.let(AppLinks::parseAddress) }
            ?.toSet()
            ?: emptySet()
        val events = obj["events"]?.jsonArray
            ?.mapNotNull { parsePushType(it.jsonPrimitive.contentOrNull) }
            ?.toSet()
            ?: emptySet()
        return PushRecipient(member = member, squadrons = squadrons, events = events)
    }

    private companion object {
        const val KEY = "push.scope.v1"
    }
}

/**
 * Gates the Android 13+ (`POST_NOTIFICATIONS`) permission prompt to at most once per installed app
 * version when push is built in and enabled. A refusal stands until a higher `versionCode` ships.
 */
class NotificationPermissionAsk(
    private val store: LinkKeyValueStore,
    private val versionCode: Int,
    private val pushEnabled: Boolean,
) {
    fun shouldAsk(sdk: Int, granted: Boolean): Boolean =
        pushEnabled && sdk >= 33 && !granted && (store.getString(KEY)?.toIntOrNull() ?: 0) < versionCode

    fun asked() {
        store.putString(KEY, versionCode.toString())
    }

    private companion object {
        const val KEY = "push.notifyAskedVersion"
    }
}
