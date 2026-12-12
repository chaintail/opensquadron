package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.squadrons.endpoints
import com.opensquadron.app.feature.squadrons.multisig
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.VerificationMismatchException
import org.junit.Test

class DualTransferRpcTest {
    private val calls = ConcurrentLinkedQueue<String>()
    private val slot = 123_456L

    private fun rpc(
        genesis: String = MAINNET_GENESIS,
        balance: Long = 9_000_000L,
        fee: JsonElement = JsonPrimitive(5000),
        valid: Boolean = true,
        end: Long = 100_150L,
        failSimulation: Boolean = false,
        wrongId: Boolean = false,
    ) = DualTransferRpc(endpoints, RpcTransport { uri, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val primary = uri.toString() == endpoints.primary
        val method = request.getValue("method").jsonPrimitive.content
        calls += "$method@$uri"
        val account = buildJsonObject {
            put("data", JsonArray(listOf(JsonPrimitive(""), JsonPrimitive("base64"))))
            put("owner", Programs.SYSTEM)
            put("lamports", if (primary) 9_000_000L else balance)
            put("executable", false)
            put("rentEpoch", 0)
        }
        fun at(value: JsonElement) = buildJsonObject {
            put("context", buildJsonObject { put("slot", slot) })
            put("value", value)
        }
        val result = when (method) {
            "getGenesisHash" -> JsonPrimitive(if (primary) MAINNET_GENESIS else genesis)
            "getMultipleAccounts" -> at(JsonArray(listOf(account)))
            "getEpochInfo" -> buildJsonObject {
                put("absoluteSlot", slot)
                put("blockHeight", 100_000L)
                put("epoch", 0)
                put("slotIndex", slot)
                put("slotsInEpoch", 432_000L)
            }
            "getLatestBlockhash" -> at(buildJsonObject {
                put("blockhash", BLOCK)
                put("lastValidBlockHeight", if (primary) 100_150L else end)
            })
            "isBlockhashValid" -> at(JsonPrimitive(primary || valid))
            "getFeeForMessage" -> at(if (primary) JsonPrimitive(5000) else fee)
            "simulateTransaction" -> {
                val params = request.getValue("params").jsonArray
                val tx = Base64.getDecoder().decode(params[0].jsonPrimitive.content)
                assertTrue(tx.copyOfRange(1, 65).all { it == 0.toByte() })
                assertEquals(JsonPrimitive(false), params[1].jsonObject["sigVerify"])
                assertEquals(JsonPrimitive(false), params[1].jsonObject["replaceRecentBlockhash"])
                at(buildJsonObject {
                    put("err", if (!primary && failSimulation) JsonPrimitive("failure") else JsonNull)
                    put("logs", JsonArray(emptyList()))
                    put("accounts", JsonArray(listOf(account)))
                })
            }
            else -> error("unexpected RPC method $method")
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", if (wrongId) JsonPrimitive(-1) else request.getValue("id"))
            put("result", result)
        }.toString()
    })

    @Test fun mainnetAccountBlockAndUnsignedSimulationUseBothProviders() = runBlocking<Unit> {
        val rpc = rpc()
        val keys = listOf(multisig.value)
        val f = TransferFixture()
        rpc.mainnet()
        assertEquals("9000000", rpc.verified(keys, slot)[multisig.value]?.lamports?.value)
        val hash = rpc.freshHash(slot)
        assertEquals(f.hash, hash)
        rpc.checkHash(hash, slot)
        assertFalse(rpc.expired(hash.expires))
        val sims = rpc.simulate(f.p.transaction(BLOCK), keys, slot)
        assertEquals("5000", sims.first.fee.toString())
        assertEquals(sims.first, sims.second)
        for (host in listOf(endpoints.primary, endpoints.secondary)) {
            for (method in listOf("getGenesisHash", "getMultipleAccounts", "getEpochInfo", "getLatestBlockhash",
                "isBlockhashValid", "getFeeForMessage", "simulateTransaction")) {
                assertTrue("$method@$host" in calls)
            }
        }
    }

    @Test fun rejectMismatchedChainBalancesHashValidityAndExpiry() = runBlocking<Unit> {
        assertFailsWith<SendStop> { rpc(genesis = "devnet").mainnet() }
        assertFailsWith<SendStop> { rpc(wrongId = true).mainnet() }
        assertFailsWith<VerificationMismatchException> { rpc(balance = 1L).verified(listOf(multisig.value), slot) }
        assertFails { rpc().verified(listOf(multisig.value), slot + 1) }
        assertFailsWith<SendStop> { rpc(valid = false).freshHash(slot) }
        assertFailsWith<SendStop> { rpc(end = 100_149L).freshHash(slot) }
        assertFailsWith<SendStop> { rpc().checkHash(RecentHash(BLOCK, 100_011L, slot), slot) }
    }

    @Test fun rejectMissingStringOrDifferentFeesAndSecondarySimulationError() = runBlocking<Unit> {
        val tx = TransferFixture().p.transaction(BLOCK)
        for (bad in listOf(JsonNull, JsonPrimitive("5000"), JsonPrimitive(4000))) {
            assertFailsWith<SendStop> { rpc(fee = bad).simulate(tx, listOf(multisig.value), slot) }
        }
        assertFailsWith<SendStop> { rpc(failSimulation = true).simulate(tx, listOf(multisig.value), slot) }
    }
}
