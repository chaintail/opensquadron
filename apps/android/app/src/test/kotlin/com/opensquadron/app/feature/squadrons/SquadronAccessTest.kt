package com.opensquadron.app.feature.squadrons

import com.opensquadron.app.feature.connect.connectProblem
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.notifications.AlertEvent
import com.opensquadron.app.feature.notifications.Observation
import com.opensquadron.app.feature.notifications.changes
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.settings.probeEndpoints
import com.opensquadron.app.wallet.ConnectOutcome
import java.io.File
import java.io.IOException
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.rpc.RpcTransport
import org.junit.Test

internal val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
internal val member = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
internal val endpoints = EndpointPair("https://rpc.alpha.example", "https://rpc.beta.example")

class SquadronAccessTest {
    private val bytes by lazy {
        val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
        val doc = Json.parseToJsonElement(File(root, "packages/vectors/out/squads/accounts.json").readText())
        val entry = doc.jsonObject.getValue("cases").jsonArray.map { it.jsonObject }
            .single { it["name"]?.jsonPrimitive?.content == "multisig_rent_some" }
        entry.getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content
            .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }

    private fun account(data: ByteArray = bytes, owner: String = SquadsAccounts.PROGRAM_ID) = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("owner", owner)
        put("lamports", 10_000_000)
        put("executable", false)
        put("rentEpoch", 0)
    }

    private fun transport(
        primary: JsonObject? = account(),
        secondary: JsonObject? = primary,
        slotGap: Long = 0,
        calls: MutableList<String> = mutableListOf(),
    ) = RpcTransport { uri, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val first = uri.toString() == endpoints.primary
        calls += uri.toString()
        val method = request.getValue("method").jsonPrimitive.content
        val row = when (method) {
            "getMultipleAccounts" -> (if (first) primary else secondary) ?: JsonNull
            "getProgramAccounts" -> buildJsonObject {
                put("pubkey", multisig.value)
                put("account", account())
            }
            else -> error("Unexpected method $method")
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", buildJsonObject {
                put("context", buildJsonObject { put("slot", 381_245_117L + if (first) 0 else slotGap) })
                put("value", JsonArray(listOf(row)))
            })
        }.toString()
    }

    @Test
    fun validatesScansAndLinksBeforeReading() {
        val link = AppLink.Squadron(multisig)
        for (valid in listOf(multisig.value, link.appUri, link.httpsUri(), " ${multisig.value} ")) {
            assertEquals(multisig, parseSquadron(valid))
        }
        for (bad in listOf("1".repeat(44), "a".repeat(257), link.appUri + "/p/1", "javascript:alert(1)",
                "https://other.example${link.path}", "opensquadron://s/${multisig.value}%2F", "solana:${multisig.value}")) {
            assertNull(parseSquadron(bad))
        }
    }

    @Test
    fun qrRoundTripAndImageBounds() {
        val pixels = qrPixels(multisig)
        assertEquals(multisig, readQr(512, 512, pixels))
        assertNull(readQr(Int.MAX_VALUE, 1, pixels))
        assertNull(readQr(512, 512, IntArray(0)))
        assertNull(readQr(100, 100, IntArray(10_000)))
    }

    @Test
    fun twoActualRequestsAndValidatedPda() = runBlocking {
        val calls = mutableListOf<String>()
        val result = readSquadronIdentity(multisig, endpoints, transport(calls = calls))
        val identity = assertIs<IdentityRead.Verified>(result).identity
        assertEquals(listOf(endpoints.primary, endpoints.secondary), calls)
        assertTrue(member in identity.members)
        assertEquals("2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE", identity.vaultZero)
        assertEquals(381_245_117L, identity.slot)
        assertEquals(IdentityRead.Invalid, readSquadronIdentity(member, endpoints, transport()))
    }

    @Test
    fun rejectsWrongOwnerWrongTypeAndMissingAccount() = runBlocking {
        for (bad in listOf(null, account(owner = member.value), account(bytes.copyOf(7)))) {
            assertEquals(IdentityRead.Invalid, readSquadronIdentity(multisig, endpoints, transport(bad)))
        }
    }

    @Test
    fun disagreementOutageAndStaleContextsNeverYieldAnIdentity() = runBlocking {
        val other = account(bytes + byteArrayOf(0))
        assertEquals(IdentityRead.Mismatch, readSquadronIdentity(multisig, endpoints, transport(secondary = other)))
        assertEquals(IdentityRead.Mismatch, readSquadronIdentity(multisig, endpoints, transport(secondary = null)))
        assertEquals(IdentityRead.Unavailable, readSquadronIdentity(multisig, endpoints, transport(slotGap = 151)))
        assertEquals(IdentityRead.Unavailable, readSquadronIdentity(multisig, endpoints, RpcTransport { _, _ -> throw IOException() }))
    }

    @Test
    fun cancellationIsNotAnInvalidAddress() {
        assertFailsWith<CancellationException> {
            runBlocking { readSquadronIdentity(multisig, endpoints, RpcTransport { _, _ -> throw CancellationException() }) }
        }
    }

    @Test
    fun indexedHintsNeedLocalMembershipAndTwoReadValidation() = runBlocking {
        val calls = mutableListOf<String>()
        assertEquals(listOf(multisig), discover(member, endpoints, transport(calls = calls)).found.map { it.address })
        assertEquals(22, calls.size) // 20 bounded hints and one de-duplicated, two-endpoint check.
        assertTrue(discover(multisig, endpoints, transport()).found.isEmpty())
        val mismatch = discover(member, endpoints, transport(secondary = null))
        assertTrue(mismatch.stop)
        assertTrue(mismatch.found.isEmpty())
        val outage = discover(member, endpoints, RpcTransport { _, _ -> throw IOException() })
        assertTrue(outage.incomplete)
    }

    @Test
    fun memberOffsetsCoverBothRentCollectorLayouts() {
        fun offset(rank: Int, rent: Boolean) = memberFilters(member, rank, rent)[1].jsonObject
            .getValue("memcmp").jsonObject.getValue("offset").jsonPrimitive.int
        assertEquals(100, offset(0, false))
        assertEquals(132, offset(0, true))
        assertEquals(429, offset(9, true))
        assertFailsWith<IllegalArgumentException> { offset(10, false) }
    }

    @Test
    fun malformedAndSameProviderPairsFailBeforeTransport() = runBlocking {
        for (url in listOf("http://rpc.example", "https://other.alpha.example", "https://rpc.beta.example#fragment",
                "https://name@host.example", "https://127.0.0.1", "https://rpc.example:99999")) {
            val candidate = endpoints.copy(secondary = url)
            val result = probeEndpoints(candidate, RpcTransport { _, _ -> throw AssertionError("No network expected") })
            assertFalse(result.passed)
        }
        assertFalse(endpoints.copy(primary = "https://rpc.example/hidden?api-key=hidden").toString().contains("hidden"))
    }

    @Test
    fun probeRequiresBothRepliesAndANonNullAccount() = runBlocking {
        val valid = probeEndpoints(endpoints, transport())
        assertTrue(valid.passed)
        assertEquals(381_245_117L, valid.slot)
        assertTrue(valid.elapsedMs.all { it != null })
        assertFalse(probeEndpoints(endpoints, transport(primary = null)).passed)
        assertFalse(probeEndpoints(endpoints, transport(secondary = null)).passed)
        assertFalse(probeEndpoints(endpoints, transport(slotGap = 151)).passed)
        assertTrue(probeEndpoints(endpoints, RpcTransport { _, _ -> throw IOException() }).error != null)
    }

    @Test
    fun untrustedNamesCannotReverseTextOrAddLines() {
        assertEquals("Wallet", readableLabel("  Wa\u202Elle\nt ", 60))
        assertEquals("Example", readableLabel("Example wallet", 7))
    }

    @Test
    fun walletErrorsNeverEchoUntrustedTransportDetails() {
        val refusal = connectProblem(ConnectOutcome.Declined)
        assertTrue(refusal.contains("cancelled"))
        assertFalse(connectProblem(ConnectOutcome.Failed("sensitive transport detail")).contains("sensitive"))
    }

    @Test
    fun comparesRefreshesWithoutRoundingOrReplayingOldProposals() {
        val old = Observation(9007199254740993uL, 1, ProposalStatus.V_active)
        assertEquals(old, Observation.parse(old.encode()))
        assertTrue(changes(null, listOf(old)).isEmpty())
        assertTrue(changes(listOf(old), listOf(old, old.copy(index = 1uL))).isEmpty())
        val now = listOf(old.copy(approvals = 2, status = ProposalStatus.V_executed), old.copy(index = old.index + 1uL))
        assertEquals(AlertEvent.entries.toSet(), changes(listOf(old), now))
        assertTrue(changes(now, now).isEmpty())
    }
}
