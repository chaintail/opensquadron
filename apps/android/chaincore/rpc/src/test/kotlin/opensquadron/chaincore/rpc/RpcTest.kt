package opensquadron.chaincore.rpc

import java.io.IOException
import java.net.URI
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import kotlin.test.*

class RpcTest {
    private val a = MockWebServer()
    private val b = MockWebServer()
    private val primary = "https://rpc.alpha.example/rpc?credential=redacted"
    private val secondary = "https://rpc.beta.test/rpc"
    private val address = "11111111111111111111111111111111"
    private val other = Base58.encode(ByteArray(32) { 7 })
    private val signature = Base58.encode(ByteArray(64) { 9 })
    private var first: (JsonObject) -> JsonElement = { accounts(listOf(info())) }
    private var second: (JsonObject) -> JsonElement = { accounts(listOf(info())) }
    private val http = HttpRpcTransport(connectTimeoutMs = 1000, readTimeoutMs = 1000)
    private val transport = RpcTransport { endpoint, body ->
        // Logical HTTPS provider identities remain distinct; only the test routes them to loopback.
        val server = if (endpoint.host == "rpc.alpha.example") a else b
        http.post(URI(server.url("/rpc").toString()), body)
    }
    private fun client() = SolanaRpc(primary, secondary, transport)
    private fun request(server: MockWebServer = a): JsonObject {
        val request = assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
        assertEquals("POST", request.method)
        assertEquals("application/json", request.getHeader("Content-Type"))
        assertEquals("no-store, no-cache", request.getHeader("Cache-Control"))
        return Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
    }
    private fun info(
        data: ByteArray = byteArrayOf(1, 2, 3),
        lamports: String = "18446744073709551615",
        owner: String = address,
        executable: Boolean = false,
    ): JsonObject = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("owner", owner)
        put("lamports", Json.parseToJsonElement(lamports)) // Real RPC numeric literal, including u64 max.
        put("executable", executable)
        put("rentEpoch", 0)
    }
    private fun contextual(value: JsonElement, slot: Long = 500): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", value)
    }
    private fun accounts(rows: List<JsonElement>, slot: Long = 500) = contextual(JsonArray(rows), slot)
    private fun dispatcher(provider: Int) = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
            val body = Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
            val result = if (provider == 0) first(body) else second(body)
            return MockResponse().setHeader("Content-Type", "application/json").setBody(buildJsonObject {
                put("jsonrpc", "2.0")
                put("id", body.field("id"))
                put("result", result)
            }.toString())
        }
    }
    @BeforeEach fun start() {
        a.dispatcher = dispatcher(0)
        b.dispatcher = dispatcher(1)
        a.start()
        b.start()
    }
    @AfterEach fun close() { a.shutdown(); b.shutdown() }

    @Test fun verifiedBatchPreservesExactLamportsNullsAndEvidence() {
        first = { accounts(listOf(info(), JsonNull), 500) }
        second = { accounts(listOf(info(), JsonNull), 501) }
        val result = client().readVerified(listOf(address, other), minContextSlot = 490)
        val rows = result.field("accounts").array()
        assertEquals("18446744073709551615", rows[0].obj().field("lamports").text())
        assertEquals(JsonNull, rows[1])
        val read = result.field("read").obj()
        assertEquals(JsonPrimitive(true), read["match"])
        assertEquals(strings(listOf(primary, secondary)), read["endpoints"])
        assertEquals("039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
            read.field("accounts").array()[0].obj().field("dataHash").text())
        assertEquals(sha256(byteArrayOf()), read.field("accounts").array()[1].obj().field("dataHash").text())
        for (server in listOf(a, b)) {
            val body = request(server)
            assertEquals("getMultipleAccounts", body.field("method").text())
            val config = body.field("params").array()[1].obj()
            assertEquals(JsonPrimitive("base64"), config["encoding"])
            assertEquals(JsonPrimitive("confirmed"), config["commitment"])
            assertEquals(JsonPrimitive(490L), config["minContextSlot"])
        }
    }

    @Test fun eachSigningAccountDisagreementStopsWithoutPayloadOrRetry() {
        val variants = listOf<JsonElement>(
            info(data = byteArrayOf(1, 2, 4)), info(lamports = "1"),
            info(owner = other), info(executable = true), JsonNull,
        )
        for (variant in variants) {
            second = { accounts(listOf(variant)) }
            val failure = assertFailsWith<VerificationMismatchException> { client().readVerified(listOf(address)) }
            assertEquals(JsonPrimitive(false), failure.read["match"])
            assertFalse(failure.read.containsKey("dataB64"))
            assertEquals(listOf("address", "dataHash", "slot"), failure.read.field("accounts").array()[0].obj().keys.toList())
        }
        assertEquals(variants.size, a.requestCount)
        assertEquals(variants.size, b.requestCount)
    }

    @Test fun missingVersusEmptyAccountDoesNotMatch() {
        first = { accounts(listOf(JsonNull)) }
        second = { accounts(listOf(info(data = byteArrayOf()))) }
        assertFailsWith<VerificationMismatchException> { client().readVerified(listOf(address)) }
    }

    @Test fun noCacheAcrossVerifiedReads() {
        val rpc = client()
        rpc.readVerified(listOf(address))
        second = { accounts(listOf(info(data = byteArrayOf(99)))) }
        assertFailsWith<VerificationMismatchException> { rpc.readVerified(listOf(address)) }
        assertEquals(2, a.requestCount)
        assertEquals(2, b.requestCount)
    }

    @Test fun providerIndependenceAndSigningCommitmentAreCheckedBeforeNetwork() {
        for (pair in listOf(
            primary to primary,
            primary to "https://other.alpha.example/rpc",
            primary to "https://RPC.ALPHA.EXAMPLE.:8443/other",
            "https://one.provider.co.uk" to "https://two.other.co.uk",
        )) {
            assertFailsWith<IllegalArgumentException> { SolanaRpc(pair.first, pair.second, transport).readVerified(listOf(address)) }
        }
        val userInfoEndpoint = URI("https", "user:pass", "alpha.example", -1, "/", null, null).toString()
        for (endpoint in listOf("http://alpha.example", userInfoEndpoint, "https://alpha.example/#x", "https://127.0.0.1")) {
            assertFailsWith<IllegalArgumentException> { SolanaRpc(endpoint, secondary, transport) }
        }
        assertFailsWith<IllegalStateException> { SolanaRpc(primary, transport = transport).readVerified(listOf(address)) }
        assertFailsWith<IllegalArgumentException> { client().readVerified(listOf(address), commitment = "processed") }
        assertFailsWith<IllegalArgumentException> { client().readVerified(emptyList()) }
        assertFailsWith<IllegalArgumentException> { client().readVerified(List(101) { address }) }
        assertEquals(0, a.requestCount + b.requestCount)
    }

    @Test fun staleContextsSlotGapsAndShortResponsesCannotVerify() {
        second = { accounts(listOf(info()), 651) }
        assertFailsWith<RpcProtocolException> { client().readVerified(listOf(address)) }
        first = { accounts(listOf(info()), 499) }
        assertFailsWith<RpcProtocolException> { client().readVerified(listOf(address), minContextSlot = 500) }
        first = { accounts(emptyList()) }
        assertFailsWith<RpcProtocolException> { client().readVerified(listOf(address)) }
    }

    @Test fun singleReadsAndChunkingUseRequestOrder() {
        first = { contextual(info()) }
        assertEquals(address, client().getAccount(address)!!.field("address").text())
        assertEquals("getAccountInfo", request().field("method").text())
        first = { contextual(JsonNull) }
        assertNull(client().getAccount(address))
        request()
        first = { body ->
            val keys = body.field("params").array()[0].array()
            accounts(keys.mapIndexed { i, _ -> if (i == 0) info() else JsonNull })
        }
        val rpc = client()
        val result = rpc.getAccounts(List(101) { if (it == 100) other else address })
        assertEquals(101, result.size)
        assertEquals(other, result[100].obj().field("address").text())
        assertEquals(100, request().field("params").array()[0].array().size)
        assertEquals(1, request().field("params").array()[0].array().size)
        assertTrue(rpc.getAccounts(emptyList()).isEmpty())
    }

    @Test fun programQueriesTranslateFiltersAndValidateOwner() {
        first = { contextual(JsonArray(listOf(buildJsonObject { put("pubkey", other); put("account", info()) }))) }
        val filters = Json.parseToJsonElement("""[{"dataSize":165},{"memcmp":{"offset":8,"bytesB58":"111"}}]""").array()
        val rows = client().getProgramAccounts(address, filters, minContextSlot = 480)
        assertEquals(other, rows[0].obj().field("address").text())
        val config = request().field("params").array()[1].obj()
        assertEquals(JsonPrimitive(true), config["withContext"])
        assertEquals(JsonPrimitive("111"), config.field("filters").array()[1].obj().field("memcmp").obj()["bytes"])
        first = { contextual(JsonArray(listOf(buildJsonObject { put("pubkey", other); put("account", info(owner = other)) }))) }
        assertFailsWith<RpcProtocolException> { client().getProgramAccounts(address, filters) }
    }

    @Test fun blockhashAndStatusesUseContractShapes() {
        first = { contextual(buildJsonObject { put("blockhash", other); put("lastValidBlockHeight", 999) }) }
        val blockhash = client().getLatestBlockhash(commitment = "finalized")
        assertEquals(JsonPrimitive(999L), blockhash["lastValidBlockHeight"])
        assertEquals(JsonPrimitive(500L), blockhash["slot"])
        assertEquals("getLatestBlockhash", request().field("method").text())
        first = { contextual(JsonArray(listOf(JsonNull, buildJsonObject {
            put("slot", 498); put("confirmationStatus", "confirmed")
            put("err", buildJsonObject { put("InstructionError", JsonArray(listOf(JsonPrimitive(0), JsonPrimitive("Custom")))) })
        }))) }
        val statuses = client().getSignatureStatuses(listOf(signature, signature))
        assertEquals(JsonNull, statuses[0])
        assertEquals(JsonPrimitive(signature), statuses[1].obj()["signature"])
        assertEquals("{\"InstructionError\":[0,\"Custom\"]}", statuses[1].obj().field("err").text())
        assertEquals(JsonPrimitive(true), request().field("params").array()[1].obj()["searchTransactionHistory"])
    }

    @Test fun statusChunksRetainNullsAndRejectShortResults() {
        first = { body ->
            val size = body.field("params").array()[0].array().size
            contextual(JsonArray(List(size) { JsonNull }))
        }
        val statuses = client().getSignatureStatuses(List(257) { signature })
        assertEquals(257, statuses.size)
        assertTrue(statuses.all { it == JsonNull })
        assertEquals(256, request().field("params").array()[0].array().size)
        assertEquals(1, request().field("params").array()[0].array().size)
        first = { contextual(JsonArray(emptyList())) }
        assertFailsWith<RpcProtocolException> { client().getSignatureStatuses(listOf(signature)) }
        assertTrue(client().getSignatureStatuses(emptyList()).isEmpty())
    }

    @Test fun simulationCarriesExplicitScopeOptionsAndPostAccounts() {
        first = { contextual(buildJsonObject {
            put("err", JsonNull); put("logs", strings(listOf("Program success"))); put("unitsConsumed", 101)
            put("accounts", JsonArray(listOf(info(), JsonNull)))
        }) }
        val simulation = client().simulate("AQID", false, true, listOf(address, other))
        assertEquals(JsonNull, simulation["err"])
        assertEquals(JsonPrimitive(101L), simulation["unitsConsumed"])
        assertEquals(JsonNull, simulation.field("accounts").array()[1])
        val config = request().field("params").array()[1].obj()
        assertEquals(JsonPrimitive(false), config["sigVerify"])
        assertEquals(JsonPrimitive(true), config["replaceRecentBlockhash"])
        assertEquals(strings(listOf(address, other)), config.field("accounts").obj()["addresses"])
        first = { contextual(buildJsonObject {
            put("err", JsonPrimitive("TimeLockNotReleased")); put("logs", JsonNull)
        }) }
        assertEquals("\"TimeLockNotReleased\"", client().simulate("AQID", false, false).field("err").text())
        assertFailsWith<IllegalArgumentException> { client().simulate("AQID", true, true) }
        assertFailsWith<IllegalArgumentException> { client().simulate("", false, true) }
        assertFailsWith<IllegalArgumentException> { client().simulate(Base64.getEncoder().encodeToString(ByteArray(1233)), false, true) }
    }

    @Test fun simulationRejectsMissingErrorsAndWrongAccountCounts() {
        first = { contextual(buildJsonObject { put("logs", JsonNull) }) }
        assertFailsWith<RpcProtocolException> { client().simulate("AQID", false, true) }
        first = { contextual(buildJsonObject {
            put("err", JsonNull); put("logs", JsonNull); put("accounts", JsonArray(emptyList()))
        }) }
        assertFailsWith<RpcProtocolException> { client().simulate("AQID", false, true, listOf(address)) }
        assertFailsWith<RpcProtocolException> { client().simulate("AQID", false, true) }
    }

    @Test fun malformedAccountsNeverReachTheSigner() {
        val invalid = listOf(
            JsonObject(info() + ("lamports" to JsonPrimitive("18446744073709551616"))),
            JsonObject(info() + ("lamports" to JsonPrimitive("1e9"))),
            JsonObject(info() + ("executable" to JsonPrimitive("false"))),
            JsonObject(info() + ("owner" to JsonPrimitive("bad"))),
            JsonObject(info() + ("data" to strings(listOf("AQ", "base64")))),
            JsonObject(info() + ("data" to strings(listOf("AQ==", "base58")))),
        )
        for (row in invalid) {
            first = { accounts(listOf(row)) }
            assertFails { client().readVerified(listOf(address)) }
        }
        assertEquals(0, b.requestCount)
    }

    @Test fun envelopeRpcErrorsAndHttpErrorsFailClosed() {
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setBody(
                """{"jsonrpc":"2.0","id":999,"result":null}""",
            )
        }
        assertFailsWith<RpcProtocolException> { client().getAccount(address) }
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val id = Json.parseToJsonElement(request.body.clone().readUtf8()).obj().field("id")
                return MockResponse().setBody("""{"jsonrpc":"2.0","id":$id,"error":{"code":-32005,"message":"busy"}}""")
            }
        }
        assertEquals(-32005L, assertFailsWith<RpcResponseException> { client().getAccount(address) }.code)
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(429).setBody("credential must not appear")
        }
        val failure = assertFailsWith<RpcTransportException> { client().readVerified(listOf(address)) }
        assertFalse(failure.message!!.contains("credential"))
        assertEquals(0, b.requestCount)
    }

    @Test fun ambiguousEnvelopeAndFailedSecondProviderCannotVerify() {
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val id = Json.parseToJsonElement(request.body.clone().readUtf8()).obj().field("id")
                return MockResponse().setBody("""{"jsonrpc":"2.0","id":$id,"result":null,"error":null}""")
            }
        }
        assertFailsWith<RpcProtocolException> { client().readVerified(listOf(address)) }
        assertEquals(0, b.requestCount)
        a.dispatcher = dispatcher(0)
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(503)
        }
        assertFailsWith<RpcTransportException> { client().readVerified(listOf(address)) }
        assertEquals(2, a.requestCount)
        assertEquals(1, b.requestCount)
    }

    @Test fun redirectsTimeoutsAndOversizedResponsesDoNotFallback() {
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(302).setHeader("Location", a.url("/redirect"))
        }
        assertFailsWith<RpcTransportException> { client().readVerified(listOf(address)) }
        assertEquals(1, a.requestCount)
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
        }
        assertFailsWith<IOException> { client().readVerified(listOf(address)) }
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setBody("x".repeat(128))
        }
        assertFailsWith<RpcTransportException> {
            HttpRpcTransport(maxResponseBytes = 16).post(URI(a.url("/").toString()), "{}")
        }
    }

    @Test fun lookupFetchUsesBothProvidersBeforeDecoding() {
        val table = ByteArray(88)
        table[0] = 1
        for (i in 4..11) table[i] = 0xff.toByte()
        table[12] = 12
        table[20] = 1
        table[21] = 1
        Base58.address(other).copyInto(table, 22)
        Base58.address(address).copyInto(table, 56)
        first = { accounts(listOf(info(table, owner = LookupTables.PROGRAM_ID))) }
        second = first
        val result = client().getLookupTable(other)!!
        assertEquals(JsonPrimitive("18446744073709551615"), result["deactivationSlot"])
        assertEquals(JsonPrimitive(other), result["authority"])
        assertEquals(strings(listOf(address)), result["addresses"])
        second = { accounts(listOf(info(table.copyOf().also { it[56] = 1 }, owner = LookupTables.PROGRAM_ID))) }
        assertFailsWith<VerificationMismatchException> { client().getLookupTable(other) }
        first = { accounts(listOf(JsonNull)) }; second = first
        assertNull(client().getLookupTable(other))
    }

    @Test fun malformedLookupTablesFailAfterComparison() {
        val valid = ByteArray(56).also { it[0] = 1 }
        for (data in listOf(ByteArray(55), ByteArray(57), ByteArray(56),
            valid.copyOf().also { it[21] = 2 }, valid.copyOf().also { it[20] = 1 }, ByteArray(56 + 257 * 32).also { it[0] = 1 })) {
            first = { accounts(listOf(info(data, owner = LookupTables.PROGRAM_ID))) }; second = first
            assertFailsWith<RpcProtocolException> { client().getLookupTable(other) }
        }
        first = { accounts(listOf(info(valid))) }; second = first
        assertFailsWith<RpcProtocolException> { client().getLookupTable(other) }
        first = { accounts(listOf(info(valid, owner = LookupTables.PROGRAM_ID))) }; second = first
        assertEquals(JsonNull, client().getLookupTable(other)!!.field("authority"))
    }

    @Test fun readVerifiedProgramAccountsComparesBothProvidersAndSendTransactionUsesNoRetries() {
        val entryA = buildJsonObject { put("pubkey", address); put("account", info(byteArrayOf(1, 2), owner = other)) }
        val entryB = buildJsonObject { put("pubkey", other); put("account", info(byteArrayOf(3, 4), owner = other)) }
        first = { contextual(JsonArray(listOf(entryB, entryA)), slot = 500) }
        second = { contextual(JsonArray(listOf(entryA, entryB)), slot = 505) }
        val verified = client().readVerifiedProgramAccounts(other)
        assertEquals(JsonPrimitive(true), verified.field("read").obj()["match"])
        assertEquals(2, verified.field("accounts").array().size)

        // Missing account on second endpoint is a non-acknowledgeable mismatch.
        second = { contextual(JsonArray(listOf(entryA)), slot = 505) }
        val mismatch = assertFailsWith<VerificationMismatchException> { client().readVerifiedProgramAccounts(other) }
        assertEquals(JsonPrimitive(false), mismatch.read["match"])

        // Slot gap > 150 fails closed.
        second = { contextual(JsonArray(listOf(entryA, entryB)), slot = 700) }
        assertFailsWith<RpcProtocolException> { client().readVerifiedProgramAccounts(other) }

        // Empty agreement succeeds.
        first = { contextual(JsonArray(emptyList()), slot = 510) }
        second = { contextual(JsonArray(emptyList()), slot = 510) }
        assertEquals(0, client().readVerifiedProgramAccounts(other).field("accounts").array().size)

        // sendTransaction passes base64 encoding and maxRetries = 0, and validates signature response.
        repeat(4) { request() }
        first = { JsonPrimitive(signature) }
        assertEquals(signature, client().sendTransaction("AQID"))
        val sentReq = request()
        assertEquals(JsonPrimitive("sendTransaction"), sentReq["method"])
        val cfg = sentReq.field("params").array()[1].obj()
        assertEquals(JsonPrimitive("base64"), cfg["encoding"])
        assertEquals(JsonPrimitive(0), cfg["maxRetries"])
        first = { JsonPrimitive("not-a-valid-sig") }
        assertFailsWith<IllegalArgumentException> { client().sendTransaction("AQID") }
    }

    @Test fun blockhashExpiryUsesEpochInfoRejectsSlotAsHeightAndTracksSlotProgression() {
        fun epochInfo(blockHeight: Long, slot: Long, epoch: Long = 700L): JsonObject = buildJsonObject {
            put("absoluteSlot", slot)
            put("blockHeight", blockHeight)
            put("epoch", epoch)
            put("slotIndex", 10_000L)
            put("slotsInEpoch", 432_000L)
            put("transactionCount", 9_000_000_000L)
        }

        val lastValid = 295_000_150L
        var heightA = 295_000_010L
        var slotA = 318_000_010L
        var heightB = 295_000_014L
        var slotB = 318_000_014L

        // 1. getEpochInfo preferred over getBlockHeight so a publicnode-like endpoint returning slot
        // on getBlockHeight still agrees cleanly as Valid and later Expired.
        first = { body ->
            when (body.field("method").text()) {
                "getEpochInfo" -> epochInfo(heightA, slotA)
                "getBlockHeight" -> JsonPrimitive(heightA)
                else -> error("unexpected ${body.field("method")}")
            }
        }
        second = { body ->
            when (body.field("method").text()) {
                "getEpochInfo" -> epochInfo(heightB, slotB)
                "getBlockHeight" -> JsonPrimitive(slotB) // buggy slot-as-height endpoint
                else -> error("unexpected ${body.field("method")}")
            }
        }
        val previous = linkedMapOf<String, EndpointHeightReading>()
        val valid = assertIs<BlockhashExpiryDecision.Valid>(client().checkBlockhashExpiry(lastValid, previous = previous))
        assertEquals(heightB, valid.blockHeight)
        assertEquals(primary to secondary, valid.endpoints)

        // Advance past lastValidBlockHeight on both endpoints -> Expired.
        heightA = lastValid + 5L
        slotA += 150L
        heightB = lastValid + 7L
        slotB += 150L
        val expired = assertIs<BlockhashExpiryDecision.Expired>(client().checkBlockhashExpiry(lastValid, previous = previous))
        assertEquals(lastValid + 5L, expired.blockHeight)

        // 2. If getEpochInfo itself returns blockHeight >= slot (one or both endpoints) -> Unknown, never Expired.
        first = { epochInfo(slotA, slotA) }
        second = { epochInfo(heightB, slotB) }
        val oneBroken = assertIs<BlockhashExpiryDecision.Unknown>(client().checkBlockhashExpiry(lastValid))
        assertEquals(UNKNOWN_EXPIRY_REASON, oneBroken.reason)

        second = { epochInfo(slotB, slotB) }
        val bothBroken = assertIs<BlockhashExpiryDecision.Unknown>(client().checkBlockhashExpiry(lastValid))
        assertEquals(UNKNOWN_EXPIRY_REASON, bothBroken.reason)

        // 3. Fallback to getSlot + getBlockHeight ONLY when getEpochInfo returns -32601/-32602,
        // and still rejects a fallback endpoint returning blockHeight == slot.
        first = { epochInfo(lastValid + 10L, 318_000_200L) }
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
                val id = body.field("id")
                val method = body.field("method").text()
                val payload = when (method) {
                    "getEpochInfo" -> """{"jsonrpc":"2.0","id":$id,"error":{"code":-32601,"message":"Method not found"}}"""
                    "getSlot" -> """{"jsonrpc":"2.0","id":$id,"result":318000202}"""
                    "getBlockHeight" -> """{"jsonrpc":"2.0","id":$id,"result":318000202}"""
                    else -> error("unexpected $method")
                }
                return MockResponse().setHeader("Content-Type", "application/json").setBody(payload)
            }
        }
        val fallbackBroken = assertIs<BlockhashExpiryDecision.Unknown>(client().checkBlockhashExpiry(lastValid))
        assertEquals(UNKNOWN_EXPIRY_REASON, fallbackBroken.reason)

        // Honest fallback with blockHeight < slot agrees -> Expired.
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
                val id = body.field("id")
                val method = body.field("method").text()
                val payload = when (method) {
                    "getEpochInfo" -> """{"jsonrpc":"2.0","id":$id,"error":{"code":-32601,"message":"Method not found"}}"""
                    "getSlot" -> """{"jsonrpc":"2.0","id":$id,"result":318000202}"""
                    "getBlockHeight" -> """{"jsonrpc":"2.0","id":$id,"result":${lastValid + 12L}}"""
                    else -> error("unexpected $method")
                }
                return MockResponse().setHeader("Content-Type", "application/json").setBody(payload)
            }
        }
        assertIs<BlockhashExpiryDecision.Expired>(client().checkBlockhashExpiry(lastValid))

        // 4. Non--32601/-32602 RPC error on getEpochInfo does NOT fall back -> Unknown.
        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
                val id = body.field("id")
                assertEquals("getEpochInfo", body.field("method").text())
                return MockResponse().setHeader("Content-Type", "application/json")
                    .setBody("""{"jsonrpc":"2.0","id":$id,"error":{"code":-32005,"message":"busy"}}""")
            }
        }
        assertIs<BlockhashExpiryDecision.Unknown>(client().checkBlockhashExpiry(lastValid))
        b.dispatcher = dispatcher(1)

        // 5. Single endpoint, same provider domain, or processed commitment -> Unknown (and readVerifiedSignatureStatus rejects).
        assertIs<BlockhashExpiryDecision.Unknown>(SolanaRpc(primary, transport = transport).checkBlockhashExpiry(lastValid))
        assertIs<BlockhashExpiryDecision.Unknown>(
            SolanaRpc(primary, "https://other.alpha.example/rpc", transport).checkBlockhashExpiry(lastValid),
        )
        assertIs<BlockhashExpiryDecision.Unknown>(client().checkBlockhashExpiry(lastValid, commitment = "processed"))
        assertFailsWith<IllegalArgumentException> {
            SolanaRpc(primary, "https://other.alpha.example/rpc", transport).readVerifiedSignatureStatus(signature)
        }
        assertFailsWith<IllegalArgumentException> {
            client().readVerifiedSignatureStatus(signature, commitment = "processed")
        }

        // 6. Pure evaluateBlockhashExpiry progression checks (mirroring packages/solana/src/expiry.ts).
        val baseA = EndpointHeightReading(primary, 455_000_000L, 477_000_000L, HeightReadingSource.EpochInfo)
        val baseB = EndpointHeightReading(secondary, 455_000_002L, 477_000_002L, HeightReadingSource.EpochInfo)
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = baseA.copy(blockHeight = 455_000_500L, slot = 477_000_005L),
                second = baseB.copy(blockHeight = 455_000_502L, slot = 477_000_007L),
                previousFirst = baseA,
                previousSecond = baseB,
            ),
        )
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = baseA.copy(blockHeight = 455_000_000L, slot = 477_000_200L),
                second = baseB.copy(blockHeight = 455_000_002L, slot = 477_000_202L),
                previousFirst = baseA,
                previousSecond = baseB,
            ),
        )
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = baseA.copy(blockHeight = 454_999_990L, slot = 477_000_005L),
                second = baseB.copy(blockHeight = 454_999_992L, slot = 477_000_007L),
                previousFirst = baseA,
                previousSecond = baseB,
            ),
        )
        // Same slot but block heights diverge.
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = EndpointHeightReading(primary, 455_000_000L, 477_000_000L, HeightReadingSource.EpochInfo),
                second = EndpointHeightReading(secondary, 455_000_030L, 477_000_000L, HeightReadingSource.EpochInfo),
            ),
        )
        // Straddling expiry boundary -> Unknown.
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = EndpointHeightReading(primary, 455_000_100L, 477_000_100L, HeightReadingSource.EpochInfo),
                second = EndpointHeightReading(secondary, 455_000_101L, 477_000_101L, HeightReadingSource.EpochInfo),
            ),
        )
        // Gap > 150 -> Unknown.
        assertIs<BlockhashExpiryDecision.Unknown>(
            evaluateBlockhashExpiry(
                lastValidBlockHeight = 455_000_100L,
                first = EndpointHeightReading(primary, 455_000_110L, 477_000_110L, HeightReadingSource.EpochInfo),
                second = EndpointHeightReading(secondary, 455_000_300L, 477_000_300L, HeightReadingSource.EpochInfo),
            ),
        )
    }
}
