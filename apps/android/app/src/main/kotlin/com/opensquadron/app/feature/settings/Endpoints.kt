package com.opensquadron.app.feature.settings

import java.net.URI
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException

/** Never print an RPC path or query. Both can contain provider credentials. */
data class EndpointPair(val primary: String, val secondary: String) {
    override fun toString() = "EndpointPair(redacted)"

    fun problem(): String? {
        for ((index, value) in listOf(primary, secondary).withIndex()) {
            if (value.length > 2048 || runCatching {
                    val uri = URI(value)
                    require(uri.port == -1 || uri.port in 1..65535)
                    SolanaRpc(value)
                }.isFailure
            ) return "Enter a valid HTTPS URL for endpoint ${index + 1}."
        }
        return if (SolanaRpc(primary, secondary).hasIndependentEndpoints()) null
        else "Choose two different RPC providers."
    }

    companion object {
        val Default = EndpointPair("https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com")
    }
}

internal data class ProbeResult(
    val tested: EndpointPair,
    val elapsedMs: List<Long?>,
    val slot: Long? = null,
    val error: String? = null,
) {
    val passed get() = slot != null && error == null
}

private const val RENT_SYSVAR = "SysvarRent111111111111111111111111111111111"

/** Time the two actual requests made by chaincore. A matching pair of null accounts is not a pass. */
internal suspend fun probeEndpoints(
    pair: EndpointPair,
    transport: RpcTransport = HttpRpcTransport(connectTimeoutMs = 8_000, readTimeoutMs = 8_000),
): ProbeResult = runInterruptible(Dispatchers.IO) {
    val elapsed = mutableListOf<Long?>(null, null)
    pair.problem()?.let { return@runInterruptible ProbeResult(pair, elapsed, error = it) }
    var leg = 0
    val timed = RpcTransport { uri, body ->
        leg = if (uri == URI(pair.primary)) 0 else 1
        val start = System.nanoTime()
        transport.post(uri, body).also {
            elapsed[leg] = (System.nanoTime() - start) / 1_000_000L
        }
    }
    try {
        val response = SolanaRpc(pair.primary, pair.secondary, timed).readVerified(listOf(RENT_SYSVAR))
        val account = response.getValue("accounts").jsonArray.single()
        require(account != JsonNull)
        ProbeResult(pair, elapsed, slot = account.jsonObject.getValue("slot").jsonPrimitive.long)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: VerificationMismatchException) {
        ProbeResult(pair, elapsed, error = "Stop. The providers returned different account data.")
    } catch (_: Exception) {
        ProbeResult(pair, elapsed, error = "Couldn’t verify both answers. Check endpoint ${leg + 1} and try again.")
    }
}
