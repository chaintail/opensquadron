package com.opensquadron.app.push

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ApiError
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DeviceRegistered
import opensquadron.chaincore.model.DeviceRegistration

/** Member session token from `POST /v1/session` used to register or remove device endpoints. */
data class PushSession(
    val token: String,
    val member: Address? = null,
) {
    init {
        require(token.isNotBlank()) { "Push session token must not be blank" }
    }
}

/** Error returned by the device registration API. Never includes bearer tokens or push targets. */
class PushApiException(
    val status: Int,
    val code: String,
    message: String,
    val retryable: Boolean = false,
) : Exception(message)

/**
 * Transport for `POST /v1/devices` and `DELETE /v1/devices/:id` (PLAN section 4.3).
 * Injectable so tests run against a fake or local HTTP server without touching Firebase.
 */
interface DeviceEndpoint {
    suspend fun registerDevice(registration: DeviceRegistration, session: PushSession): DeviceRegistered
    suspend fun unregisterDevice(deviceId: String, session: PushSession)
}

/** Standard `HttpURLConnection` implementation of [DeviceEndpoint] using frozen contract schemas. */
class HttpDeviceEndpoint(
    serverUrl: String,
    private val connectTimeoutMs: Int = 10_000,
    private val readTimeoutMs: Int = 15_000,
    private val maxResponseBytes: Int = 64 * 1024,
    private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
) : DeviceEndpoint {
    private val baseUrl: String = serverUrl.trim().trimEnd('/')

    init {
        require(connectTimeoutMs > 0 && readTimeoutMs > 0 && maxResponseBytes in 1024..(1024 * 1024))
    }

    override suspend fun registerDevice(
        registration: DeviceRegistration,
        session: PushSession,
    ): DeviceRegistered = withContext(dispatcher) {
        val element = ContractJson.encodeToElement(registration)
        ContractJson.validate("DeviceRegistration", element)
        val body = request(
            method = "POST",
            path = DEVICES_PATH,
            session = session,
            requestBody = element.toString(),
        )
        try {
            ContractJson.decode<DeviceRegistered>("DeviceRegistered", body)
        } catch (_: Exception) {
            throw PushApiException(0, "INVALID_RESPONSE", "Device registration response did not match contract")
        }
    }

    override suspend fun unregisterDevice(deviceId: String, session: PushSession) = withContext(dispatcher) {
        require(deviceId.isNotBlank()) { "Device id must not be blank" }
        val encoded = URLEncoder.encode(deviceId, Charsets.UTF_8.name()).replace("+", "%20")
        request(
            method = "DELETE",
            path = "$DEVICES_PATH/$encoded",
            session = session,
            requestBody = null,
        )
        Unit
    }

    private fun request(
        method: String,
        path: String,
        session: PushSession,
        requestBody: String?,
    ): String {
        if (baseUrl.isEmpty()) {
            throw PushApiException(0, "NO_SERVER", "No server URL is configured")
        }
        val endpoint = try {
            URI("$baseUrl$path")
        } catch (_: Exception) {
            throw PushApiException(0, "INVALID_URL", "Server URL is invalid")
        }
        val allowed = endpoint.scheme == "https" ||
            (endpoint.scheme == "http" && endpoint.host in LOOPBACK_HOSTS)
        if (!allowed) {
            throw PushApiException(0, "INSECURE_URL", "Server connection requires HTTPS")
        }

        val connection = try {
            endpoint.toURL().openConnection() as HttpURLConnection
        } catch (_: IOException) {
            throw PushApiException(0, "UNREACHABLE", "Server could not be reached", retryable = true)
        }

        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Authorization", "Bearer ${session.token}")
            connection.setRequestProperty("Cache-Control", "no-store, no-cache")
            if (requestBody != null) {
                val bytes = requestBody.toByteArray(Charsets.UTF_8)
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }

            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.use(::readBounded).orEmpty()
            if (status in 200..299) return body

            val parsedError = runCatching {
                ContractJson.decode<ApiError>("ApiError", body)
            }.getOrNull()
            throw PushApiException(
                status = status,
                code = parsedError?.error?.code ?: "HTTP_$status",
                message = parsedError?.error?.message ?: "Server answered HTTP $status",
                retryable = status == 408 || status == 429 || status >= 500,
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: PushApiException) {
            throw error
        } catch (_: IOException) {
            throw PushApiException(0, "UNREACHABLE", "Server connection failed", retryable = true)
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(stream: InputStream): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (true) {
            val read = stream.read(buffer)
            if (read == -1) break
            if (read > maxResponseBytes - output.size()) {
                throw PushApiException(0, "RESPONSE_TOO_LARGE", "Server response exceeded limit")
            }
            output.write(buffer, 0, read)
        }
        return output.toString(Charsets.UTF_8.name())
    }

    companion object {
        const val DEVICES_PATH = "/v1/devices"
        private val LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "[::1]")
    }
}
