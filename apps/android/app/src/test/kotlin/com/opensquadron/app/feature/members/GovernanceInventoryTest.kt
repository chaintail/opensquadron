package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.send.SendStop
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.VerificationMismatchException
import org.junit.Test

class GovernanceInventoryTest {
    private val f = GovernanceFixture()
    private val row = f.limitRow()
    private val calls = ConcurrentLinkedQueue<String>()

    private fun inventory(empty: Boolean = false, disagreement: Boolean = false, changed: Boolean = false) =
        DeviceGovernanceRpc(f.pair, RpcTransport { uri, body ->
            val request = Json.parseToJsonElement(body).jsonObject
            val method = request.getValue("method").jsonPrimitive.content
            calls.add("$method@$uri")
            val program = method == "getProgramAccounts"
            val info = buildJsonObject {
                put("owner", row.owner.value)
                put("lamports", if (changed && !program) 4_000_000 else row.lamports.value.toLong())
                put("data", JsonArray(listOf(JsonPrimitive(row.dataB64), JsonPrimitive("base64"))))
                put("executable", false)
                put("rentEpoch", 0)
            }
            val params = request.getValue("params").jsonArray
            assertEquals(JsonPrimitive(f.hash.slot), params[1].jsonObject["minContextSlot"])
            val rows = if (program) {
                val filter = params[1].jsonObject.getValue("filters").jsonArray.single().jsonObject.getValue("memcmp").jsonObject
                assertEquals(JsonPrimitive(0), filter["offset"])
                val prefix = Base64.getDecoder().decode(row.dataB64).copyOf(40)
                assertEquals(JsonPrimitive(Base58.encode(prefix)), filter["bytes"])
                if (empty || disagreement && uri.toString() == f.pair.secondary) JsonArray(emptyList())
                else JsonArray(listOf(buildJsonObject { put("pubkey", row.address.value); put("account", info) }))
            } else {
                assertEquals("getMultipleAccounts", method)
                assertEquals(JsonPrimitive(row.address.value), params[0].jsonArray.single())
                JsonArray(listOf(info))
            }
            buildJsonObject {
                put("jsonrpc", "2.0")
                put("id", request.getValue("id"))
                put("result", buildJsonObject {
                    put("context", buildJsonObject { put("slot", f.hash.slot) })
                    put("value", rows)
                })
            }.toString()
        })

    @Test fun bothEndpointsEnumerateTheSameScopedRowsAndRecheckThemByKey() = runBlocking<Unit> {
        val limits = inventory().limits(f.id, f.hash.slot)
        assertEquals(listOf(decodeLimit(row, f.id)), limits.entries)
        assertEquals(4, calls.size)
        for (host in listOf(f.pair.primary, f.pair.secondary)) {
            assertTrue("getProgramAccounts@$host" in calls)
            assertTrue("getMultipleAccounts@$host" in calls)
        }
    }

    @Test fun emptyIsDistinctFromDisagreementOrAStalePointRead() = runBlocking<Unit> {
        assertTrue(inventory(empty = true).limits(f.id, f.hash.slot).entries.isEmpty())
        assertFailsWith<VerificationMismatchException> { inventory(disagreement = true).limits(f.id, f.hash.slot) }
        assertFailsWith<SendStop> { inventory(changed = true).limits(f.id, f.hash.slot) }
    }
}
