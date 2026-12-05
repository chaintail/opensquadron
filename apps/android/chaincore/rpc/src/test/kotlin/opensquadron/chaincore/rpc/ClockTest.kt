package opensquadron.chaincore.rpc

import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ClockTest {
    private val a = MockWebServer()
    private val b = MockWebServer()
    private val primary = "https://rpc.alpha.example/rpc"
    private val secondary = "https://rpc.beta.test/rpc"
    private val otherAddress = "11111111111111111111111111111111"
    private val signature = Base58.encode(ByteArray(64) { 9 })
    private val http = HttpRpcTransport(connectTimeoutMs = 1000, readTimeoutMs = 1000)
    private val transport = RpcTransport { endpoint, body ->
        val server = if (endpoint.host == "rpc.alpha.example") a else b
        http.post(URI(server.url("/rpc").toString()), body)
    }

    private var first: (JsonObject) -> JsonElement = { accounts(listOf(JsonNull)) }
    private var second: (JsonObject) -> JsonElement = { accounts(listOf(JsonNull)) }

    private fun client(
        epA: String = primary,
        epB: String? = secondary,
    ) = SolanaRpc(epA, epB, transport)

    private fun clockBytes(
        slot: Long,
        unixTimestamp: Long,
        epoch: Long = 700L,
        epochStartTimestamp: Long = unixTimestamp - 100L,
        leaderScheduleEpoch: Long = epoch + 1L,
    ): ByteArray {
        val buf = ByteBuffer.allocate(40).order(ByteOrder.LITTLE_ENDIAN)
        buf.putLong(0, slot)
        buf.putLong(8, epochStartTimestamp)
        buf.putLong(16, epoch)
        buf.putLong(24, leaderScheduleEpoch)
        buf.putLong(32, unixTimestamp)
        return buf.array()
    }

    private fun clockAccountJson(
        data: ByteArray,
        address: String = CLOCK_SYSVAR,
        owner: String = SYSVAR_OWNER,
        executable: Boolean = false,
        slot: Long = 1000L,
    ): JsonObject = buildJsonObject {
        put("address", address)
        put("owner", owner)
        put("lamports", "1")
        put("executable", executable)
        put("dataB64", Base64.getEncoder().encodeToString(data))
        put("slot", slot)
    }

    private fun rawRpcAccount(
        data: ByteArray,
        owner: String = SYSVAR_OWNER,
        executable: Boolean = false,
    ): JsonObject = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("owner", owner)
        put("lamports", 1)
        put("executable", executable)
        put("rentEpoch", 0)
    }

    private fun accounts(rows: List<JsonElement>, slot: Long = 1000L): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", JsonArray(rows))
    }

    private fun takeRequest(server: MockWebServer): JsonObject {
        val req = assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
        return Json.parseToJsonElement(req.body.clone().readUtf8()).obj()
    }

    private fun dispatcher(provider: Int) = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
            val body = Json.parseToJsonElement(request.body.clone().readUtf8()).obj()
            val result = if (provider == 0) first(body) else second(body)
            return MockResponse().setHeader("Content-Type", "application/json").setBody(
                buildJsonObject {
                    put("jsonrpc", "2.0")
                    put("id", body.field("id"))
                    put("result", result)
                }.toString(),
            )
        }
    }

    @BeforeEach
    fun start() {
        a.dispatcher = dispatcher(0)
        b.dispatcher = dispatcher(1)
        a.start()
        b.start()
    }

    @AfterEach
    fun close() {
        a.shutdown()
        b.shutdown()
    }

    @Test
    fun clockAgreementWithinToleranceAndSwappedEndpoints() {
        assertEquals(150L, MAX_SLOT_GAP)
        assertEquals(150L, MAX_CLOCK_SECONDS_GAP)

        val earlier = clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L, epoch = 700L))
        val later = clockAccountJson(clockBytes(slot = 1001L, unixTimestamp = 1_800_000_001L, epoch = 700L))
        val expected = SolanaClock(slot = 1000L, epoch = 700L, unixTimestamp = 1_800_000_000L)

        // Both endpoint orders yield the earlier clock.
        assertEquals(expected, clockAgreement(earlier, later))
        assertEquals(expected, clockAgreement(later, earlier))

        // Equal timestamps tie-break on the earlier slot regardless of endpoint order.
        val sameTimeLaterSlot = clockAccountJson(clockBytes(slot = 1005L, unixTimestamp = 1_800_000_000L, epoch = 700L))
        assertEquals(expected, clockAgreement(earlier, sameTimeLaterSlot))
        assertEquals(expected, clockAgreement(sameTimeLaterSlot, earlier))
    }

    @Test
    fun clockAgreementExactlyAtToleranceAndJustBeyond() {
        val base = clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L, epoch = 700L))
        val expectedBase = SolanaClock(slot = 1000L, epoch = 700L, unixTimestamp = 1_800_000_000L)

        // Exactly at slot tolerance (150) -> agrees.
        val atSlotTolerance = clockAccountJson(clockBytes(slot = 1150L, unixTimestamp = 1_800_000_000L, epoch = 700L))
        assertEquals(expectedBase, clockAgreement(base, atSlotTolerance))
        assertEquals(expectedBase, clockAgreement(atSlotTolerance, base))

        // Exactly at timestamp tolerance (150 s) -> agrees.
        val atTimeTolerance = clockAccountJson(clockBytes(slot = 1001L, unixTimestamp = 1_800_000_150L, epoch = 700L))
        assertEquals(expectedBase, clockAgreement(base, atTimeTolerance))
        assertEquals(expectedBase, clockAgreement(atTimeTolerance, base))

        // Both slot and time simultaneously at exact tolerance (150, 150 s) -> agrees.
        val atBothTolerances = clockAccountJson(clockBytes(slot = 1150L, unixTimestamp = 1_800_000_150L, epoch = 700L))
        assertEquals(expectedBase, clockAgreement(base, atBothTolerances))
        assertEquals(expectedBase, clockAgreement(atBothTolerances, base))

        // Slot gap 151 -> rejected in both orders.
        val slotTooFar = clockAccountJson(clockBytes(slot = 1151L, unixTimestamp = 1_800_000_001L, epoch = 700L))
        assertNull(clockAgreement(base, slotTooFar))
        assertNull(clockAgreement(slotTooFar, base))

        // Timestamp gap 151 s -> rejected in both orders.
        val timeTooFar = clockAccountJson(clockBytes(slot = 1001L, unixTimestamp = 1_800_000_151L, epoch = 700L))
        assertNull(clockAgreement(base, timeTooFar))
        assertNull(clockAgreement(timeTooFar, base))
    }

    @Test
    fun clockOfSafeIntegerBoundsAndMalformedData() {
        val maxSafe = 9_007_199_254_740_991L // 2^53 - 1
        val minSafe = -9_007_199_254_740_991L // -(2^53 - 1)

        // Boundary safe integers accepted.
        assertEquals(
            SolanaClock(slot = maxSafe, epoch = maxSafe, unixTimestamp = maxSafe),
            clockOf(clockAccountJson(clockBytes(slot = maxSafe, unixTimestamp = maxSafe, epoch = maxSafe))),
        )
        assertEquals(
            SolanaClock(slot = 0L, epoch = 0L, unixTimestamp = minSafe),
            clockOf(clockAccountJson(clockBytes(slot = 0L, unixTimestamp = minSafe, epoch = 0L))),
        )

        // Values exceeding 2^53 - 1 or Long.MAX_VALUE / unsigned u64 high-bit rejected.
        assertNull(clockOf(clockAccountJson(clockBytes(slot = maxSafe + 1L, unixTimestamp = 1_800_000_000L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = Long.MAX_VALUE, unixTimestamp = 1_800_000_000L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = -1L, unixTimestamp = 1_800_000_000L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L, epoch = maxSafe + 1L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L, epoch = Long.MAX_VALUE))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L, epoch = -1L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = maxSafe + 1L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = minSafe - 1L))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = Long.MAX_VALUE))))
        assertNull(clockOf(clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = Long.MIN_VALUE))))

        // Malformed metadata and payload lengths.
        val valid = clockAccountJson(clockBytes(slot = 1000L, unixTimestamp = 1_800_000_000L))
        assertNull(clockAgreement(null, valid))
        assertNull(clockAgreement(valid, null))
        assertNull(clockOf(clockAccountJson(clockBytes(1000L, 1_800_000_000L), address = otherAddress)))
        assertNull(clockOf(clockAccountJson(clockBytes(1000L, 1_800_000_000L), owner = otherAddress)))
        assertNull(clockOf(clockAccountJson(clockBytes(1000L, 1_800_000_000L), executable = true)))
        assertNull(clockOf(clockAccountJson(ByteArray(0))))
        assertNull(clockOf(clockAccountJson(ByteArray(32))))
        assertNull(clockOf(clockAccountJson(ByteArray(39))))
        assertNull(clockOf(clockAccountJson(ByteArray(41))))
        assertNull(clockOf(JsonObject(valid + ("dataB64" to JsonPrimitive("not-valid-base64!!!")))))
        assertNull(clockOf(JsonObject(valid - "owner")))
    }

    @Test
    fun readClockMatchesTypeScriptQa03aNumbersAndSigningRules() {
        // Matches packages/solana/test/qa03a.test.ts BLOCKER-3 cases.
        val legA = 1000L to 1_800_000_000L
        val legB = 1001L to 1_800_000_001L
        for ((c1, c2) in listOf(legA to legB, legB to legA)) {
            first = { accounts(listOf(rawRpcAccount(clockBytes(c1.first, c1.second, epoch = 700L))), slot = 1000L) }
            second = { accounts(listOf(rawRpcAccount(clockBytes(c2.first, c2.second, epoch = 700L))), slot = 1000L) }
            val result = client().readClock()
            assertTrue(result.read.match)
            assertEquals(primary to secondary, result.read.endpoints)
            assertEquals(1000L to 1000L, result.read.slots)
            assertEquals(SolanaClock(slot = 1000L, epoch = 700L, unixTimestamp = 1_800_000_000L), result.clock)
            for (server in listOf(a, b)) {
                val req = takeRequest(server)
                assertEquals("getMultipleAccounts", req.field("method").text())
                assertEquals(strings(listOf(CLOCK_SYSVAR)), req.field("params").array()[0])
                assertEquals(JsonPrimitive("confirmed"), req.field("params").array()[1].obj()["commitment"])
                assertEquals(JsonPrimitive("base64"), req.field("params").array()[1].obj()["encoding"])
            }
        }

        // readVerified still compares Clock byte-for-byte and reports the mismatch.
        first = { accounts(listOf(rawRpcAccount(clockBytes(1000L, 1_800_000_000L))), slot = 1000L) }
        second = { accounts(listOf(rawRpcAccount(clockBytes(1001L, 1_800_000_001L))), slot = 1000L) }
        assertFailsWith<VerificationMismatchException> { client().readVerified(listOf(CLOCK_SYSVAR)) }
        takeRequest(a); takeRequest(b)

        // Context-slot gap of 150 succeeds; 151 throws RpcProtocolException.
        first = { accounts(listOf(rawRpcAccount(clockBytes(1000L, 1_800_000_000L))), slot = 1000L) }
        second = { accounts(listOf(rawRpcAccount(clockBytes(1000L, 1_800_000_000L))), slot = 1150L) }
        assertTrue(client().readClock().read.match)
        takeRequest(a); takeRequest(b)

        second = { accounts(listOf(rawRpcAccount(clockBytes(1000L, 1_800_000_000L))), slot = 1151L) }
        val gapErr = assertFailsWith<RpcProtocolException> { client().readClock() }
        assertTrue(gapErr.message!!.contains("slot gap"))
        takeRequest(a); takeRequest(b)

        // Clocks outside the rule return match=false, clock=null.
        val baseBytes = clockBytes(1000L, 1_800_000_000L)
        first = { accounts(listOf(rawRpcAccount(baseBytes)), slot = 1000L) }
        val mismatches = listOf<Pair<String, JsonElement>>(
            "seconds gap 151" to rawRpcAccount(clockBytes(1001L, 1_800_000_151L)),
            "clock slot gap 151" to rawRpcAccount(clockBytes(1151L, 1_800_000_001L)),
            "wrong owner" to rawRpcAccount(clockBytes(1001L, 1_800_000_001L), owner = otherAddress),
            "executable" to rawRpcAccount(clockBytes(1001L, 1_800_000_001L), executable = true),
            "missing" to JsonNull,
            "short 32 bytes" to rawRpcAccount(ByteArray(32)),
        )
        for ((name, secondAccount) in mismatches) {
            second = { accounts(listOf(secondAccount), slot = 1000L) }
            val result = client().readClock()
            assertFalse(result.read.match, name)
            assertNull(result.clock, name)
            takeRequest(a); takeRequest(b)
        }

        // Signing-read commitment and domain independence are enforced before any network call.
        val beforeCount = a.requestCount + b.requestCount
        assertFailsWith<IllegalArgumentException> { client().readClock(commitment = "processed") }
        assertFailsWith<IllegalArgumentException> {
            client("https://a.one.example/", "https://b.one.example/").readClock()
        }
        assertFailsWith<IllegalStateException> { client(primary, null).readClock() }
        assertEquals(beforeCount, a.requestCount + b.requestCount)
    }

    @Test
    fun sendOptionsSecondarySendAndErrorMetadata() {
        first = { JsonPrimitive(signature) }
        second = { JsonPrimitive(signature) }

        val rpc = client()
        assertEquals(
            signature,
            rpc.sendTransaction(
                "AQID",
                commitment = "confirmed",
                options = SendOptions(skipPreflight = true, maxRetries = 2L, minContextSlot = 500L),
            ),
        )
        val primaryReq = takeRequest(a)
        assertEquals("sendTransaction", primaryReq.field("method").text())
        val primaryCfg = primaryReq.field("params").array()[1].obj()
        assertEquals(JsonPrimitive("base64"), primaryCfg["encoding"])
        assertEquals(JsonPrimitive("confirmed"), primaryCfg["preflightCommitment"])
        assertEquals(JsonPrimitive(true), primaryCfg["skipPreflight"])
        assertEquals(JsonPrimitive(2L), primaryCfg["maxRetries"])
        assertEquals(JsonPrimitive(500L), primaryCfg["minContextSlot"])

        assertEquals(signature, rpc.sendTransactionToSecondary("AQID", options = SendOptions(maxRetries = 0L)))
        val secondaryReq = takeRequest(b)
        assertEquals("sendTransaction", secondaryReq.field("method").text())
        assertEquals(JsonPrimitive(0L), secondaryReq.field("params").array()[1].obj()["maxRetries"])

        assertFailsWith<IllegalStateException> { client(primary, null).sendTransactionToSecondary("AQID") }
        assertFailsWith<IllegalArgumentException> { SendOptions(maxRetries = -1L) }
        assertFailsWith<IllegalArgumentException> { SendOptions(minContextSlot = 9_007_199_254_740_992L) }

        // RpcResponseException exposes rpcMessage and retryable classification; RpcTransportException exposes httpStatus.
        a.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val id = Json.parseToJsonElement(request.body.clone().readUtf8()).obj().field("id")
                return MockResponse().setBody(
                    """{"jsonrpc":"2.0","id":$id,"error":{"code":-32005,"message":"Node is behind"}}""",
                )
            }
        }
        val retryableErr = assertFailsWith<RpcResponseException> { rpc.sendTransaction("AQID") }
        assertEquals(-32005L, retryableErr.code)
        assertEquals("Node is behind", retryableErr.rpcMessage)
        assertTrue(retryableErr.retryable)

        b.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(405).setBody("secret-body")
        }
        val httpErr = assertFailsWith<RpcTransportException> { rpc.sendTransactionToSecondary("AQID") }
        assertEquals(405, httpErr.httpStatus)
        assertFalse(httpErr.message!!.contains("secret-body"))
    }
}
