package com.opensquadron.app.feature.home

import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.QR_SIDE
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.assets.decodeDecimals
import com.opensquadron.app.feature.assets.decodeToken
import com.opensquadron.app.feature.assets.receivePixels
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.squadrons.endpoints
import com.opensquadron.app.feature.squadrons.member
import com.opensquadron.app.feature.squadrons.multisig
import java.io.IOException
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.RpcTransport
import org.junit.Test

class VaultReaderTest {
    private val vault = vaultAddress(multisig, 0)
    private val mint = PercolatorDecoder.USDC_MINT
    private val requests = ConcurrentLinkedQueue<Pair<String, String>>()
    private val tokenData = ByteArray(165).apply {
        Base58.address(mint).copyInto(this)
        Base58.address(vault.value).copyInto(this, 32)
        fill((-1).toByte(), 64, 72)
        this[108] = 2
    }
    private val mintData = ByteArray(82).apply { this[44] = 6; this[45] = 1 }

    private fun account(owner: String, data: ByteArray, amount: Long = 1) = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("owner", owner)
        put("lamports", amount)
        put("executable", false)
        put("rentEpoch", 0)
    }

    private fun info(data: ByteArray, owner: String = Programs.TOKEN) =
        AccountInfo(member, Address(owner), U64("1"), false, Base64.getEncoder().encodeToString(data), 1000)

    private fun transport(
        disagree: String? = null,
        unavailableIndex: Boolean = false,
        duplicates: Boolean = false,
        discoverySlot: Long = 1000,
    ) = RpcTransport { uri, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val params = request.getValue("params").jsonArray
        val endpoint = uri.toString()
        val discovery = request.getValue("method").jsonPrimitive.content == "getTokenAccountsByOwner"
        val rows = if (discovery) {
            assertEquals(endpoints.primary, endpoint)
            assertEquals(vault.value, params[0].jsonPrimitive.content)
            if (unavailableIndex) throw IOException()
            val program = params[1].jsonObject.getValue("programId").jsonPrimitive.content
            if (program == Programs.TOKEN) List(if (duplicates) 2 else 1) {
                buildJsonObject { put("pubkey", member.value) }
            } else emptyList()
        } else params.first().jsonArray.map { entry ->
            val key = entry.jsonPrimitive.content
            requests.add(endpoint to key)
            if (endpoint == endpoints.secondary && disagree == key) JsonNull
            else when (key) {
                vault.value -> account(Programs.SYSTEM, byteArrayOf(), 9_007_199_254_740_993L)
                member.value -> account(Programs.TOKEN, tokenData)
                mint -> account(Programs.TOKEN, mintData)
                else -> error("Unexpected key")
            }
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", buildJsonObject {
                put("context", buildJsonObject { put("slot", if (discovery) discoverySlot else 1000L) })
                put("value", JsonArray(rows))
            })
        }.toString()
    }

    @Test
    fun confirmsLamportsTokenAndDecimalsAgainstBothProviders() = runBlocking {
        var native: BalanceRead.Verified? = null
        val result = VaultReader(endpoints, transport()).read(multisig, listOf(0), 900) { native = it }
        val done = assertIs<BalanceRead.Verified>(result)
        assertEquals("9007199.254740993", native?.items?.single()?.exact)
        assertEquals(setOf(0), native?.incompleteVaults)
        assertEquals(1000L, done.earliestSlot)
        assertTrue(done.incompleteVaults.isEmpty())
        val token = done.items.single { it.name == "USDC" }
        assertEquals("18446744073709551615", token.raw)
        assertEquals("18446744073709.551615", token.exact)
        assertTrue(token.frozen)
        for (key in listOf(vault.value, member.value, mint)) {
            assertEquals(setOf(endpoints.primary, endpoints.secondary), requests.filter { it.second == key }.map { it.first }.toSet())
        }
    }

    @Test
    fun anyAccountMismatchStopsTheEntireRead() = runBlocking {
        for (key in listOf(vault.value, member.value, mint)) {
            assertEquals(BalanceRead.Mismatch, VaultReader(endpoints, transport(disagree = key)).read(multisig, listOf(0), 900))
        }
    }

    @Test
    fun discoveryNeverOverridesVerifiedAmountsOrPretendsToBeComplete() = runBlocking {
        for (transport in listOf(transport(unavailableIndex = true), transport(duplicates = true), transport(discoverySlot = 800))) {
            val read = assertIs<BalanceRead.Verified>(VaultReader(endpoints, transport).read(multisig, listOf(0), 900))
            assertEquals("SOL", read.items.single().mint)
            assertEquals(setOf(0), read.incompleteVaults)
        }
    }

    @Test
    fun rejectsBadLayoutsWrongOwnersAndCrossProgramMintData() {
        assertFailsWith<IllegalArgumentException> { decodeToken(info(tokenData), Programs.TOKEN, member) }
        assertFailsWith<IllegalArgumentException> { decodeToken(info(tokenData + 1.toByte()), Programs.TOKEN, vault) }
        assertFailsWith<IllegalArgumentException> { decodeToken(info(tokenData.copyOf().apply { this[108] = 0 }), Programs.TOKEN, vault) }
        assertFailsWith<IllegalArgumentException> { decodeDecimals(info(mintData), Programs.TOKEN_2022) }
        assertFailsWith<IllegalArgumentException> { decodeDecimals(info(ByteArray(82)), Programs.TOKEN) }
        val extended = info(tokenData + 2.toByte(), Programs.TOKEN_2022)
        assertTrue(decodeToken(extended, Programs.TOKEN_2022, vault).frozen)
        val data = mintData.copyOf(166).apply { this[165] = 1; this[44] = (-1).toByte() }
        assertEquals(255, decodeDecimals(info(data, Programs.TOKEN_2022), Programs.TOKEN_2022))
        assertEquals(257, Holding(0, mint, "1", 255).exact.length)
    }

    @Test
    fun noRpcOnBadSelectionAndCancelsCleanly() {
        runBlocking {
            for (ids in listOf(listOf(-1), listOf(256), listOf(0, 0), emptyList())) {
                assertEquals(BalanceRead.Unavailable, VaultReader(endpoints, transport()).read(multisig, ids, 900))
            }
            assertTrue(requests.isEmpty())
            val cancelled = VaultReader(endpoints, RpcTransport { _, _ -> throw CancellationException() })
            assertFailsWith<CancellationException> { cancelled.read(multisig, listOf(0), 900) }
        }
    }

    @Test
    fun qrEncodesOnlyTheLocallyDerivedVaultAddress() {
        assertEquals("2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE", vault.value)
        for (index in listOf(0, 1, 255)) {
            val address = vaultAddress(multisig, index)
            val bitmap = BinaryBitmap(HybridBinarizer(RGBLuminanceSource(QR_SIDE, QR_SIDE, receivePixels(address))))
            assertEquals(address.value, QRCodeReader().decode(bitmap).text)
            assertNotEquals(multisig, address)
        }
        assertFailsWith<IllegalArgumentException> { vaultAddress(multisig, 256) }
    }
}
