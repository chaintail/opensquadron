package com.opensquadron.app.push

import com.opensquadron.app.wallet.MemberAlertSignIn
import com.opensquadron.app.wallet.MemberPurpose
import java.net.CookieHandler
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.PushType
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58

/** Credentials never appear in a data class, persistent state, error message or URL. */
internal class PushSession(
    val scope: AlertScope,
    val token: String,
    val expiresAt: Long,
    val purpose: MemberPurpose = MemberPurpose.Alerts,
    val issuedAt: Long = 0,
) {
    init { require(token.matches(Regex("[a-zA-Z0-9_-]{43}"))) }
    fun validAt(now: Long) = now in issuedAt until expiresAt
}

/** The only API calls available to an agent review. No caller-provided URL, payload or headers. */
internal enum class AgentRequest(val needsMember: Boolean) {
    Agent(false), Policy(false), Runs(true), Run(true), Briefing(true), Pause(true);

    fun path(multisig: Address, id: String? = null): String {
        Base58.address(multisig.value)
        require(id == null || this in listOf(Runs, Run) && Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}").matches(id))
        val segment = when (this) {
            Agent, Pause -> "agent"
            Policy -> "policy"
            Runs -> "agent/runs?limit=10" + (id?.let { "&before=$it" } ?: "")
            Run -> "agent/runs/${requireNotNull(id)}"
            Briefing -> "agent/briefings/latest"
        }
        return "squadrons/${multisig.value}/$segment"
    }

    fun checkSession(multisig: Address, session: PushSession?, now: Long) {
        if (!needsMember) require(session == null)
        else {
            require(session != null && session.purpose == MemberPurpose.AgentReview && session.scope.multisig == multisig)
            if (!session.validAt(now)) throw AlertException(AlertFailure.Expired)
        }
    }
}

internal enum class AlertFailure(val description: String) {
    Expired("Sign in again to finish this change."),
    Unavailable("The server hasn’t enabled Android delivery."),
    Owned("This phone already belongs to another member here. Remove alerts with that wallet first."),
    Membership("Couldn’t verify current membership on Solana mainnet. Check both RPC providers."),
    Permission("Allow notifications in Android settings first."),
    Wallet("Couldn’t verify the wallet signature. Use the connected wallet and allow message signing."),
    Device("Couldn’t get this phone’s notification address. Check Google Play services and try again."),
    Local("Couldn’t save the change on this phone. Check available storage and try again."),
    Interrupted("The active wallet, squadron or connection changed. Review the change again."),
    Network("Couldn’t confirm the change with the server. Check your connection and retry."),
}

internal class AlertException(val reason: AlertFailure) : Exception(reason.name)

internal interface DeviceEndpoint {
    suspend fun session(scope: AlertScope, proof: MemberAlertSignIn, signature: String): PushSession
    suspend fun register(session: PushSession, target: String, events: Set<PushType>): String
    suspend fun remove(session: PushSession, digest: String, id: String?)
}

internal fun interface AlertHttp {
    suspend fun exchange(path: String, bearer: String?, body: JsonObject?): Pair<Int, String>
}

/** Only the build-pinned API receives a proof or credential, including on a redirect. */
internal object AlertHttps : AlertHttp {
    override suspend fun exchange(path: String, bearer: String?, body: JsonObject?): Pair<Int, String> =
        send(path, bearer, body, if (body == null) "DELETE" else "POST", 8192)

    suspend fun agent(
        multisig: Address,
        operation: AgentRequest,
        session: PushSession? = null,
        id: String? = null,
    ): Pair<Int, String> {
        val path = operation.path(multisig, id)
        operation.checkSession(multisig, session, System.currentTimeMillis())
        val pause = operation == AgentRequest.Pause
        val body = if (pause) buildJsonObject { put("paused", true) } else null
        val result = send(path, session?.token, body, if (pause) "PATCH" else "GET", 2 * 1024 * 1024)
        operation.checkSession(multisig, session, System.currentTimeMillis())
        if (session != null) when (result.first) {
            401 -> throw AlertException(AlertFailure.Expired)
            403 -> throw AlertException(AlertFailure.Membership)
        }
        return result
    }

    private suspend fun send(
        path: String, bearer: String?, body: JsonObject?, method: String, limit: Int,
    ): Pair<Int, String> =
        runInterruptible(Dispatchers.IO) {
            check(CookieHandler.getDefault() == null)
            val connection = URL(MemberAlertSignIn.API + "/v1/" + path).openConnection() as HttpsURLConnection
            try {
                connection.apply {
                    instanceFollowRedirects = false
                    connectTimeout = 10_000
                    readTimeout = 10_000
                    useCaches = false
                    requestMethod = method
                    setRequestProperty("Accept", "application/json")
                    bearer?.let { setRequestProperty("Authorization", "Bearer $it") }
                    if (body != null) {
                        val bytes = body.toString().toByteArray()
                        doOutput = true
                        setFixedLengthStreamingMode(bytes.size)
                        setRequestProperty("Content-Type", "application/json")
                        outputStream.use { it.write(bytes) }
                    }
                }
                val code = connection.responseCode
                val stream = if (code in 200..203) connection.inputStream else connection.errorStream
                val text = stream?.use {
                    val bytes = ByteArray(limit + 1)
                    var size = 0
                    while (size < bytes.size) {
                        val n = it.read(bytes, size, bytes.size - size)
                        if (n <= 0) break
                        size += n
                    }
                    require(size < bytes.size)
                    String(bytes, 0, size, Charsets.UTF_8)
                }.orEmpty()
                code to text
            } finally {
                connection.disconnect()
            }
        }
}

internal class HttpDeviceEndpoint(
    private val http: AlertHttp = AlertHttps,
    private val now: () -> Long = System::currentTimeMillis,
) : DeviceEndpoint {
    private suspend fun call(path: String, session: PushSession?, body: JsonObject?, expected: Int): JsonObject {
        if (session != null && !session.validAt(now())) throw AlertException(AlertFailure.Expired)
        val (status, text) = http.exchange(path, session?.token, body)
        if (status != expected) {
            val error = runCatching {
                Json.parseToJsonElement(text).jsonObject["error"]?.jsonObject?.get("code")?.jsonPrimitive?.content
            }.getOrNull()
            throw AlertException(when {
                status == 401 -> AlertFailure.Expired
                status == 403 -> AlertFailure.Membership
                error == "CHANNEL_UNAVAILABLE" -> AlertFailure.Unavailable
                error == "TARGET_OWNED" -> AlertFailure.Owned
                else -> AlertFailure.Network
            })
        }
        return if (status == 204) JsonObject(emptyMap()) else Json.parseToJsonElement(text).jsonObject
    }

    override suspend fun session(scope: AlertScope, proof: MemberAlertSignIn, signature: String): PushSession {
        require(proof.member == scope.member.value && proof.multisig == scope.multisig.value && proof.fresh(now()))
        val response = call("session", null, buildJsonObject {
            put("address", proof.member)
            put("message", proof.message)
            put("signature", signature)
        }, 200)
        require(response["address"] == JsonPrimitive(proof.member))
        val token = response.getValue("token").jsonPrimitive.also { require(it.isString) }.content
        val expiry = response.getValue("expiresAt").jsonPrimitive.also { require(!it.isString) }.long
        require(expiry > now() && expiry <= proof.expiresAt)
        return PushSession(scope, token, expiry, proof.purpose, proof.issuedAt)
    }

    override suspend fun register(session: PushSession, target: String, events: Set<PushType>): String {
        require(session.purpose == MemberPurpose.Alerts && events.isNotEmpty())
        val response = call("devices", session, buildJsonObject {
            put("multisig", session.scope.multisig.value)
            put("channel", "fcm")
            put("target", target)
            put("events", JsonArray(events.map { JsonPrimitive(it.wireName()) }))
        }, 201)
        return response.getValue("id").jsonPrimitive.also { require(it.isString) }.content.also {
            require(registrationId.matches(it))
        }
    }

    override suspend fun remove(session: PushSession, digest: String, id: String?) {
        require(session.purpose == MemberPurpose.Alerts && targetDigest.matches(digest))
        if (id != null) {
            require(registrationId.matches(id))
            // The server may retire an invalid address itself. Verify absence by owner and digest
            // when an ID has disappeared, including a lost DELETE response.
            if (!session.validAt(now())) throw AlertException(AlertFailure.Expired)
            when (http.exchange("devices/$id", session.token, null).first) {
                204 -> return
                404 -> Unit
                401 -> throw AlertException(AlertFailure.Expired)
                else -> throw AlertException(AlertFailure.Network)
            }
        }
        call("devices/revoke", session, buildJsonObject {
            put("multisig", session.scope.multisig.value)
            put("channel", "fcm")
            put("targetSha256", digest)
        }, 204)
    }
}
