package opensquadron.chaincore.rpc

import java.io.IOException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.serialization.json.*
import org.junit.jupiter.api.Test

class GenesisTest {
    private val primary = "https://rpc.alpha.example"
    private val secondary = "https://rpc.beta.test"
    private val mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
    private val other = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
    private val requests = mutableListOf<String>()

    private fun route(answer: (String) -> JsonElement) = RpcTransport { uri, raw ->
        val request = Json.parseToJsonElement(raw).jsonObject
        assertEquals(JsonPrimitive("getGenesisHash"), request["method"])
        assertEquals(JsonArray(emptyList()), request["params"])
        requests += uri.host
        buildJsonObject {
            put("id", request.getValue("id"))
            put("jsonrpc", "2.0")
            put("result", answer(uri.host))
        }.toString()
    }

    @Test
    fun noCacheAcrossWalletHandoff() {
        var second = mainnet
        val client = SolanaRpc(primary, secondary, route { JsonPrimitive(if (it == "rpc.beta.test") second else mainnet) })
        client.verifyMainnet()
        second = other
        assertFailsWith<RpcProtocolException> { client.verifyMainnet() }
        assertEquals(listOf("rpc.alpha.example", "rpc.beta.test", "rpc.alpha.example", "rpc.beta.test"), requests)
    }

    @Test
    fun matchingWrongClusterAndInvalidRepliesStop() {
        for (answer in listOf(JsonPrimitive(other), JsonNull, JsonPrimitive(0), JsonPrimitive(" $mainnet"))) {
            assertFailsWith<RpcProtocolException> { SolanaRpc(primary, secondary, route { answer }).verifyMainnet() }
        }
        assertFailsWith<IOException> {
            SolanaRpc(primary, secondary, route { if (it == "rpc.beta.test") throw IOException("unavailable") else JsonPrimitive(mainnet) })
                .verifyMainnet()
        }
    }

    @Test
    fun independentProvidersRequiredBeforeAnyRequest() {
        val transport = route { JsonPrimitive(mainnet) }
        assertFailsWith<IllegalStateException> { SolanaRpc(primary, null, transport).verifyMainnet() }
        assertFailsWith<IllegalArgumentException> {
            SolanaRpc(primary, "https://second.alpha.example", transport).verifyMainnet()
        }
        assertEquals(emptyList(), requests)
    }
}
