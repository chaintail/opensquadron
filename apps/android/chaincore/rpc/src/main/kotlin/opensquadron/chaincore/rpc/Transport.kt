package opensquadron.chaincore.rpc

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI

/** Injectable at the HTTP boundary, so tests exercise real HTTP without contacting a chain. */
fun interface RpcTransport {
    fun post(endpoint: URI, body: String): String
}

class RpcTransportException(message: String) : IOException(message)
class RpcProtocolException(message: String) : IOException(message)
class RpcResponseException(val code: Long) : IOException("RPC returned error $code")

/** Android-compatible blocking I/O. Call from an I/O dispatcher, never the UI thread. */
class HttpRpcTransport(
    private val connectTimeoutMs: Int = 10000,
    private val readTimeoutMs: Int = 15000,
    private val maxResponseBytes: Int = 16 * 1024 * 1024,
) : RpcTransport {
    init {
        require(connectTimeoutMs > 0 && readTimeoutMs > 0 && maxResponseBytes in 1..(64 * 1024 * 1024))
    }

    override fun post(endpoint: URI, body: String): String {
        require(endpoint.scheme == "https" || (endpoint.scheme == "http" &&
            endpoint.host in setOf("localhost", "127.0.0.1", "[::1]"))) { "RPC requires HTTPS" }
        val connection = endpoint.toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Cache-Control", "no-store, no-cache")
            val bytes = body.toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
            if (connection.responseCode != 200) {
                throw RpcTransportException("RPC HTTP status ${connection.responseCode}")
            }
            return connection.inputStream.use { stream ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val size = stream.read(buffer)
                    if (size == -1) break
                    if (size > maxResponseBytes - output.size()) throw RpcTransportException("RPC response exceeds limit")
                    output.write(buffer, 0, size)
                }
                output.toString(Charsets.UTF_8.name())
            }
        } finally {
            connection.disconnect()
        }
    }
}
