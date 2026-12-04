package com.opensquadron.app.feature.links

import android.content.Intent
import android.net.Uri
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.ContractJson

/** Validation and safe intent helpers for Telegram targets and bot links. */
object TelegramTarget {
    private const val MAX_URL_LENGTH = 256
    private val chatTargetPattern = Regex("^(?:-?[1-9][0-9]*|@[A-Za-z][A-Za-z0-9_]{4,31})$")
    private val allowedBotHosts = setOf("t.me", "telegram.me")

    /**
     * Validates a Telegram chat id or `@username` using the same rule enforced by
     * `POST /v1/devices` on the server (`apps/server/src/notify/router.ts`).
     */
    fun isValidChatTarget(target: String): Boolean = chatTargetPattern.matches(target)

    /**
     * Validates and normalizes a bot launch URL returned by the server. Only HTTPS URLs on
     * `t.me` or `telegram.me` with no userinfo or custom port are accepted.
     */
    fun normalizeBotUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f }) return null
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        if (uri.scheme != "https") return null
        val host = uri.host?.lowercase() ?: return null
        if (host !in allowedBotHosts) return null
        if (uri.rawUserInfo != null || uri.port != -1) return null
        val path = uri.rawPath ?: return null
        if (path.length < 2 || !path.startsWith("/") || ".." in path) return null
        return trimmed
    }

    /** Builds a browsable `ACTION_VIEW` intent for a validated Telegram bot link, or null if invalid. */
    fun openBotIntent(botUrl: String): Intent? {
        val valid = normalizeBotUrl(botUrl) ?: return null
        return Intent(Intent.ACTION_VIEW, Uri.parse(valid)).addCategory(Intent.CATEGORY_BROWSABLE)
    }
}

/** Whether Telegram alerts are linked for the current member session. */
sealed interface TelegramLinkStatus {
    data object NotLinked : TelegramLinkStatus
    data class Linked(val handle: String) : TelegramLinkStatus
}

/** One-time bot linking challenge returned by the server. */
data class TelegramLinkStart(
    val code: String,
    val botUrl: String,
)

/** Result of sending a test alert over Telegram. */
data class TelegramTestResult(
    val delivered: Boolean,
    val atEpochMs: Long,
)

/** Error raised by [TelegramLinkClient] calls. Never carries session tokens. */
class TelegramLinkException(
    val status: Int,
    val code: String,
    message: String,
    val retryable: Boolean = false,
) : Exception(message)

/**
 * Client for the one-time code Telegram linking flow used by S26.
 *
 * Matches `apps/web/src/features/notifications/serverClient.ts`:
 * - `GET    /v1/notify/telegram`
 * - `POST   /v1/notify/telegram/link`
 * - `GET    /v1/notify/telegram/link/:code`
 * - `POST   /v1/notify/telegram/test`
 * - `DELETE /v1/notify/telegram`
 *
 * All calls authenticate with the member session from `POST /v1/session`; no key leaves the phone.
 */
interface TelegramLinkClient {
    suspend fun status(): TelegramLinkStatus
    suspend fun startLink(): TelegramLinkStart
    suspend fun checkLink(code: String): TelegramLinkStatus
    suspend fun sendTest(): Boolean
    suspend fun unlink()
}

/** Standard `HttpURLConnection` implementation of [TelegramLinkClient]. */
class HttpTelegramLinkClient(
    serverUrl: String,
    private val sessionToken: () -> String?,
    private val connectTimeoutMs: Int = 10_000,
    private val readTimeoutMs: Int = 15_000,
    private val maxResponseBytes: Int = 64 * 1024,
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
) : TelegramLinkClient {
    private val baseUrl: String = serverUrl.trim().trimEnd('/')

    init {
        require(connectTimeoutMs > 0 && readTimeoutMs > 0 && maxResponseBytes in 1024..(1024 * 1024))
    }

    override suspend fun status(): TelegramLinkStatus =
        parseStatus(call("GET", "/v1/notify/telegram"))

    override suspend fun startLink(): TelegramLinkStart {
        val obj = call("POST", "/v1/notify/telegram/link")
            ?: throw TelegramLinkException(0, "EMPTY_RESPONSE", "Server returned no link challenge")
        val code = obj["code"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw TelegramLinkException(0, "INVALID_RESPONSE", "Server returned no link code")
        val rawUrl = obj["botUrl"]?.jsonPrimitive?.contentOrNull
            ?: throw TelegramLinkException(0, "INVALID_RESPONSE", "Server returned no Telegram bot URL")
        val botUrl = TelegramTarget.normalizeBotUrl(rawUrl)
            ?: throw TelegramLinkException(0, "INVALID_BOT_URL", "Server returned an untrusted bot URL")
        return TelegramLinkStart(code = code, botUrl = botUrl)
    }

    override suspend fun checkLink(code: String): TelegramLinkStatus {
        require(code.isNotBlank()) { "Link code must not be blank" }
        val encoded = URLEncoder.encode(code, Charsets.UTF_8.name()).replace("+", "%20")
        return parseStatus(call("GET", "/v1/notify/telegram/link/$encoded"))
    }

    override suspend fun sendTest(): Boolean {
        val obj = call("POST", "/v1/notify/telegram/test")
        return obj?.get("delivered")?.jsonPrimitive?.booleanOrNull == true
    }

    override suspend fun unlink() {
        call("DELETE", "/v1/notify/telegram")
    }

    private fun parseStatus(obj: JsonObject?): TelegramLinkStatus {
        val linked = obj?.get("linked")?.jsonPrimitive?.booleanOrNull == true
        val handle = obj?.get("handle")?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        return if (linked && handle != null) TelegramLinkStatus.Linked(handle) else TelegramLinkStatus.NotLinked
    }

    private suspend fun call(method: String, path: String): JsonObject? = withContext(dispatcher) {
        if (baseUrl.isEmpty()) {
            throw TelegramLinkException(0, "NO_SERVER", "No server URL is configured")
        }
        val token = sessionToken()?.takeIf { it.isNotBlank() }
            ?: throw TelegramLinkException(401, "NO_SESSION", "Sign in as a squadron member first")
        val endpoint = try {
            URI("$baseUrl$path")
        } catch (_: Exception) {
            throw TelegramLinkException(0, "INVALID_URL", "Server URL is invalid")
        }
        val allowed = endpoint.scheme == "https" ||
            (endpoint.scheme == "http" && endpoint.host in LOOPBACK_HOSTS)
        if (!allowed) {
            throw TelegramLinkException(0, "INSECURE_URL", "Server connection requires HTTPS")
        }

        val connection = try {
            endpoint.toURL().openConnection() as HttpURLConnection
        } catch (_: IOException) {
            throw TelegramLinkException(0, "UNREACHABLE", "Server could not be reached", retryable = true)
        }

        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Cache-Control", "no-store, no-cache")
            if (method == "POST") {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(0)
                connection.outputStream.close()
            }

            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.use(::readBounded).orEmpty()
            if (code == 204) return@withContext null
            if (code !in 200..299) {
                throw TelegramLinkException(
                    status = code,
                    code = "HTTP_$code",
                    message = "Server answered HTTP $code",
                    retryable = code == 408 || code == 429 || code >= 500,
                )
            }
            if (body.isBlank()) return@withContext null
            try {
                ContractJson.codec.parseToJsonElement(body).jsonObject
            } catch (_: Exception) {
                throw TelegramLinkException(code, "INVALID_JSON", "Server returned malformed JSON")
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: TelegramLinkException) {
            throw error
        } catch (_: IOException) {
            throw TelegramLinkException(0, "UNREACHABLE", "Server connection failed", retryable = true)
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(stream: java.io.InputStream): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (true) {
            val read = stream.read(buffer)
            if (read == -1) break
            if (read > maxResponseBytes - output.size()) {
                throw TelegramLinkException(0, "RESPONSE_TOO_LARGE", "Server response exceeded limit")
            }
            output.write(buffer, 0, read)
        }
        return output.toString(Charsets.UTF_8.name())
    }

    private companion object {
        val LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "[::1]")
    }
}

/** UI-agnostic state machine for the Telegram link flow (ready to bind once phone screens land). */
sealed interface TelegramLinkUiState {
    data object Idle : TelegramLinkUiState
    data object Loading : TelegramLinkUiState
    data object NotLinked : TelegramLinkUiState
    data class Linking(
        val start: TelegramLinkStart,
        val polling: Boolean,
    ) : TelegramLinkUiState
    data class Linked(
        val handle: String,
        val testing: Boolean = false,
        val lastTest: TelegramTestResult? = null,
    ) : TelegramLinkUiState
    data class Error(val message: String) : TelegramLinkUiState
}

/** Coordinates Telegram link setup, polling, test alerts, and unlinking without UI dependencies. */
class TelegramLinkController(
    private val client: TelegramLinkClient,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val pollIntervalMs: Long = DEFAULT_POLL_INTERVAL_MS,
) {
    private val _state = MutableStateFlow<TelegramLinkUiState>(TelegramLinkUiState.Idle)
    val state: StateFlow<TelegramLinkUiState> = _state.asStateFlow()

    private var pollJob: Job? = null

    fun refresh(): Job = scope.launch {
        stopPolling()
        _state.value = TelegramLinkUiState.Loading
        _state.value = try {
            when (val status = client.status()) {
                TelegramLinkStatus.NotLinked -> TelegramLinkUiState.NotLinked
                is TelegramLinkStatus.Linked -> TelegramLinkUiState.Linked(status.handle)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            TelegramLinkUiState.Error(error.message ?: "Could not load Telegram status")
        }
    }

    fun startLinking(): Job = scope.launch {
        stopPolling()
        _state.value = TelegramLinkUiState.Loading
        try {
            val start = client.startLink()
            _state.value = TelegramLinkUiState.Linking(start = start, polling = true)
            startPolling(start)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            _state.value = TelegramLinkUiState.Error(error.message ?: "Could not start Telegram link")
        }
    }

    fun cancelLinking() {
        stopPolling()
        if (_state.value is TelegramLinkUiState.Linking) {
            _state.value = TelegramLinkUiState.NotLinked
        }
    }

    suspend fun pollOnce(code: String): TelegramLinkStatus {
        val status = client.checkLink(code)
        if (status is TelegramLinkStatus.Linked) {
            stopPolling()
            _state.value = TelegramLinkUiState.Linked(status.handle)
        }
        return status
    }

    fun sendTest(): Job = scope.launch {
        val current = _state.value as? TelegramLinkUiState.Linked ?: return@launch
        if (current.testing) return@launch
        _state.value = current.copy(testing = true)
        val delivered = try {
            client.sendTest()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
        val latest = _state.value as? TelegramLinkUiState.Linked ?: return@launch
        _state.value = latest.copy(
            testing = false,
            lastTest = TelegramTestResult(delivered = delivered, atEpochMs = now()),
        )
    }

    fun unlink(): Job = scope.launch {
        stopPolling()
        try {
            client.unlink()
            _state.value = TelegramLinkUiState.NotLinked
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            _state.value = TelegramLinkUiState.Error(error.message ?: "Could not unlink Telegram")
        }
    }

    fun stopPolling() {
        pollJob?.cancel()
        pollJob = null
    }

    private fun startPolling(start: TelegramLinkStart) {
        pollJob?.cancel()
        pollJob = scope.launch {
            while (isActive) {
                delay(pollIntervalMs)
                val linked = try {
                    client.checkLink(start.code)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                if (linked is TelegramLinkStatus.Linked) {
                    _state.value = TelegramLinkUiState.Linked(linked.handle)
                    return@launch
                }
            }
        }
    }

    companion object {
        const val DEFAULT_POLL_INTERVAL_MS = 3_000L
    }
}
