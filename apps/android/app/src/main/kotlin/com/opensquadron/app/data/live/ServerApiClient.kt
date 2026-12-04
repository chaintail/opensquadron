package com.opensquadron.app.data.live

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import opensquadron.chaincore.model.ApiError
import opensquadron.chaincore.model.ContractJson
import com.opensquadron.app.data.api.RepositoryResult

/** Raw HTTP response returned by [ServerApiTransport]. */
data class HttpReply(
    val statusCode: Int,
    val body: String,
)

/** Injectable HTTP GET boundary for server read-model calls. */
fun interface ServerApiTransport {
    fun get(uri: URI): HttpReply
}

class ServerTransportException(message: String) : IOException(message)

/** Blocking HTTP client for read-path server projections. Call on an I/O dispatcher. */
class HttpServerApiTransport(
    private val connectTimeoutMs: Int = 10_000,
    private val readTimeoutMs: Int = 15_000,
    private val maxResponseBytes: Int = 8 * 1024 * 1024,
    private val maxErrorBytes: Int = 64 * 1024,
) : ServerApiTransport {
    init {
        require(connectTimeoutMs > 0 && readTimeoutMs > 0) { "Timeouts must be positive" }
        require(maxResponseBytes in 1..(64 * 1024 * 1024)) { "Invalid response byte limit" }
        require(maxErrorBytes in 1..maxResponseBytes) { "Invalid error byte limit" }
    }

    override fun get(uri: URI): HttpReply {
        validateServerUri(uri)
        val connection = uri.toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "GET"
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Cache-Control", "no-store, no-cache")
            val status = connection.responseCode
            val body = if (status in 200..299) {
                readBounded(connection.inputStream, maxResponseBytes)
            } else {
                connection.errorStream?.let { readBounded(it, maxErrorBytes) } ?: ""
            }
            return HttpReply(statusCode = status, body = body)
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(stream: InputStream, limit: Int): String = stream.use { input ->
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            if (read > limit - output.size()) throw ServerTransportException("Server response exceeds limit")
            output.write(buffer, 0, read)
        }
        output.toString(Charsets.UTF_8.name())
    }
}

internal fun validateServerUri(uri: URI) {
    require(uri.host != null && uri.rawUserInfo == null && uri.rawFragment == null) {
        "Server API URL must not carry user information or fragments"
    }
    val loopback = uri.host in setOf("localhost", "127.0.0.1", "[::1]")
    require(uri.scheme == "https" || (uri.scheme == "http" && loopback)) {
        "Server API requires HTTPS except on loopback"
    }
}

/**
 * Typed client for read-path projections served by `apps/server`.
 * Never used to decide what a human signs. When [baseUrl] is absent, read-path calls report
 * [RepositoryResult.Unavailable] so a multisig continues working with RPC endpoints alone.
 */
internal class ServerApiClient(
    baseUrl: String?,
    private val transport: ServerApiTransport = HttpServerApiTransport(),
) {
    private val basePrefix: String? = baseUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
        val uri = URI(raw)
        validateServerUri(uri)
        require(uri.rawQuery == null) { "Server API base URL must not carry a query string" }
        raw.trimEnd('/')
    }

    val isConfigured: Boolean get() = basePrefix != null

    inline fun <reified T> getModel(
        shape: String,
        path: String,
        resource: String,
        treatUnprocessableAsUnavailable: Boolean = false,
    ): RepositoryResult<T> = get(path, resource, treatUnprocessableAsUnavailable) { body ->
        ContractJson.decode(shape, body)
    }

    fun getJsonObject(path: String, resource: String): RepositoryResult<JsonObject> =
        get(path, resource) { body ->
            ContractJson.codec.parseToJsonElement(body) as? JsonObject
                ?: throw IllegalArgumentException("Expected a JSON object")
        }

    fun <T> get(
        path: String,
        resource: String,
        treatUnprocessableAsUnavailable: Boolean = false,
        decode: (String) -> T,
    ): RepositoryResult<T> {
        val prefix = basePrefix ?: return RepositoryResult.Unavailable(resource)
        require(path.startsWith("/")) { "API path must start with '/'" }
        val uri = URI(prefix + path)
        validateServerUri(uri)
        val reply = try {
            transport.get(uri)
        } catch (_: ServerTransportException) {
            return RepositoryResult.Failure("RESPONSE_TOO_LARGE", "The server response exceeded the safe size limit.")
        } catch (_: IOException) {
            if (Thread.currentThread().isInterrupted) throw CancellationException("Request cancelled")
            return RepositoryResult.Unavailable(resource)
        }
        return when (reply.statusCode) {
            200 -> try {
                RepositoryResult.Success(decode(reply.body))
            } catch (_: SerializationException) {
                RepositoryResult.Failure("INVALID_RESPONSE", "The server returned unreadable data for $resource.")
            } catch (_: IllegalArgumentException) {
                RepositoryResult.Failure("INVALID_RESPONSE", "The server returned data that violated the contract for $resource.")
            }
            404 -> RepositoryResult.NotFound(resource)
            422 -> if (treatUnprocessableAsUnavailable) {
                RepositoryResult.Unavailable(resource)
            } else {
                apiFailure(reply.statusCode, reply.body)
            }
            502, 503, 504 -> RepositoryResult.Unavailable(resource)
            else -> apiFailure(reply.statusCode, reply.body)
        }
    }

    private fun apiFailure(statusCode: Int, body: String): RepositoryResult.Failure {
        val parsed = if (body.isNotBlank()) {
            try {
                ContractJson.decode<ApiError>("ApiError", body)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        return if (parsed != null) {
            RepositoryResult.Failure(parsed.error.code, parsed.error.message)
        } else {
            RepositoryResult.Failure("HTTP_$statusCode", "Server returned HTTP $statusCode.")
        }
    }
}
