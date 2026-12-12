package com.opensquadron.app.feature.swap

import android.os.SystemClock
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import javax.net.ssl.HttpsURLConnection
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal enum class SwapVenue(val label: String, val variant: Int, val program: String) {
    ONE("1DEX", 48, "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"),
    BYREAL("Byreal", 156, "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2"),
    RAYDIUM("Raydium CLMM", 26, "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"),
}

// Keyless V2 returns the route and instructions together. Never send the member, endpoint URLs
// or wallet data. The taker must be the vault PDA, including for a watch-only quote.
internal fun buildUri(order: SwapOrder): URI {
    val fields = linkedMapOf(
        "inputMint" to order.sell.spl, "outputMint" to order.buy.spl, "amount" to order.amount,
        "slippageBps" to order.slippage.toString(), "taker" to order.scope.vault,
        "wrapAndUnwrapSol" to order.native.toString(), "maxAccounts" to "48",
        "dexes" to (order.venue?.label ?: SwapVenue.entries.joinToString(",") { it.label }),
        "transactionVersion" to "0",
    )
    if (order.venue != null) fields["onlyDirectRoutes"] = "true"
    val query = fields.entries.joinToString("&") { (key, value) -> "$key=${URLEncoder.encode(value, "UTF-8")}" }
    return URI("https://api.jup.ag/swap/v2/build?$query")
}

internal fun interface SwapRouter {
    suspend fun build(order: SwapOrder): String
}

internal object JupiterClient : SwapRouter {
    private val mutex = Mutex()
    private var next = 0L

    override suspend fun build(order: SwapOrder): String = mutex.withLock {
        delay((next - SystemClock.elapsedRealtime()).coerceAtLeast(0L))
        next = SystemClock.elapsedRealtime() + 2_050L
        try {
            runInterruptible(Dispatchers.IO) { receive(buildUri(order)) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (stop: SendStop) {
            throw stop
        } catch (_: Exception) {
            throw SendStop("Couldn’t reach Jupiter. Check your connection and try again.")
        }
    }

    private fun receive(uri: URI): String {
        val connection = uri.toURL().openConnection() as HttpsURLConnection
        return try {
            connection.apply {
                instanceFollowRedirects = false
                requestMethod = "GET"
                useCaches = false
                connectTimeout = 5_000
                readTimeout = 8_000
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Cache-Control", "no-store")
            }
            when (connection.responseCode) {
                200 -> Unit
                429 -> throw SendStop("Jupiter is busy. Wait a moment and refresh the quote.")
                400, 404, 422 -> throw SendStop("No supported route was found. Try a different amount or venue.")
                else -> throw SendStop("Jupiter quotes are unavailable right now. Try again later.")
            }
            ensureTransfer(connection.contentType?.substringBefore(';')?.trim() == "application/json", NO_ROUTE)
            val start = SystemClock.elapsedRealtime()
            connection.inputStream.use { stream ->
                val buffer = ByteArray(4096)
                val bytes = ByteArrayOutputStream()
                while (true) {
                    val count = stream.read(buffer)
                    if (count == -1) break
                    ensureTransfer(count > 0 && bytes.size() + count <= 196_608 &&
                        SystemClock.elapsedRealtime() - start < 10_000L, NO_ROUTE)
                    bytes.write(buffer, 0, count)
                }
                Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes.toByteArray())).toString()
            }
        } finally {
            connection.disconnect()
        }
    }
}
