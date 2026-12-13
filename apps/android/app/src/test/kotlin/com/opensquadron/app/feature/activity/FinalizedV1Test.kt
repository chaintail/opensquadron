package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.dapps.BrowserPacket
import com.opensquadron.app.feature.dapps.BrowserRefusal
import com.opensquadron.app.wallet.TestKeyPair
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.WalletTestData
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.StringWriter
import java.math.BigInteger
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Test

/** Independent offline fixture writer using one disposable payer. Deliberately lives in test sources only. */
internal fun v1Fixture(
    payer: TestKeyPair, steps: List<TransactionInstruction>, priority: BigInteger? = BigInteger("9007199254740993"),
    compute: Long? = 180_000, loaded: Long? = 64_000, heap: Long? = null,
): Pair<ByteArray, JsonObject> {
    val keys = steps.flatMap { it.accounts }
    val writable = (listOf(payer.address) + keys.filter { it.isWritable }.map { it.pubkey }).distinct()
    val readonly = (keys.map { it.pubkey } + steps.map { it.programId }).distinct() - writable.toSet()
    val addresses = writable + readonly
    val mask = (if (priority != null) 3 else 0) + (if (compute != null) 4 else 0) +
        (if (loaded != null) 8 else 0) + (if (heap != null) 16 else 0)
    val message = ByteArrayOutputStream()
    fun le(value: BigInteger, width: Int) {
        for (i in 0 until width) message.write(value.shiftRight(i * 8).toInt() and 255)
    }
    message.write(byteArrayOf(-127, 1, 0, readonly.size.toByte()))
    le(mask.toBigInteger(), 4)
    message.write(payer.publicKey)
    message.write(steps.size)
    message.write(addresses.size)
    addresses.forEach { message.write(Base58.address(it)) }
    priority?.let { le(it, 8) }
    for (n in listOfNotNull(compute, loaded, heap)) le(n.toBigInteger(), 4)
    for (step in steps) {
        message.write(addresses.indexOf(step.programId))
        message.write(step.accounts.size)
        le(step.data.size.toBigInteger(), 2)
    }
    for (step in steps) {
        step.accounts.forEach { message.write(addresses.indexOf(it.pubkey)) }
        message.write(step.data)
    }
    val signed = payer.sign(message.toByteArray())
    val result = buildJsonObject {
        put("version", 1)
        put("slot", 8999L)
        put("blockTime", 1_799_999_999L)
        put("transaction", buildJsonObject {
            put("signatures", JsonArray(listOf(JsonPrimitive(Base58.encode(signed)))))
            put("message", buildJsonObject {
                put("header", buildJsonObject {
                    put("numRequiredSignatures", 1)
                    put("numReadonlySignedAccounts", 0)
                    put("numReadonlyUnsignedAccounts", readonly.size)
                })
                put("accountKeys", JsonArray(addresses.map { JsonPrimitive(it) }))
                put("recentBlockhash", payer.address)
                put("transactionConfig", buildJsonObject {
                    put("priorityFee", priority?.let { Json.parseToJsonElement(it.toString()) } ?: JsonNull)
                    put("computeUnitLimit", compute?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("loadedAccountsDataSizeLimit", loaded?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("heapSize", heap?.let { JsonPrimitive(it) } ?: JsonNull)
                })
                put("instructions", JsonArray(steps.map { step -> buildJsonObject {
                    put("programIdIndex", addresses.indexOf(step.programId))
                    put("accounts", JsonArray(step.accounts.map { JsonPrimitive(addresses.indexOf(it.pubkey)) }))
                    put("data", Base58.encode(step.data))
                    put("stackHeight", JsonNull)
                } }))
            })
        })
        put("meta", buildJsonObject {
            put("err", JsonNull)
            put("fee", 9_007_199_254_745_993L)
            put("preBalances", JsonArray(List(addresses.size) { JsonPrimitive(9_007_199_254_745_994L) }))
            put("postBalances", JsonArray(List(addresses.size) { JsonPrimitive(if (it == 0) 1L else 9_007_199_254_745_994L) }))
        })
    }
    return (message.toByteArray() + signed) to result
}

internal val kitV1 by lazy {
    val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
    val data = File(root, "apps/android/app/src/test/resources/activity/v1-vector.json").readBytes()
    assertEquals("82aabe83450350491b4bced077cd3760d27f100d1a692e541be77c46dc48af40", TransferProposal.sha256Hex(data))
    Json.parseToJsonElement(data.decodeToString()).jsonObject
}

internal fun JsonObject.v1entry(address: String): HistoryEntry {
    val signature = getValue("transaction").jsonObject.getValue("signatures").jsonArray.first().jsonPrimitive.content
    val at = get("blockTime")?.takeUnless { it == JsonNull }?.jsonPrimitive?.long?.times(1000L)
    return HistoryEntry(address, signature, getValue("slot").jsonPrimitive.long, at, null)
}

internal fun v1HistoryRow(address: String) = v1Fixture(
    WalletTestData.keyPair(777), listOf(TransactionInstruction(SquadsPda.PROGRAM_ID,
        listOf(AccountMeta(address, isWritable = true)), byteArrayOf(1, 2, 3))),
).second

private fun JsonObject.replace(key: String, value: JsonElement) = JsonObject(this + (key to value))
private fun JsonObject.changeMessage(change: (JsonObject) -> JsonObject): JsonObject {
    val tx = getValue("transaction").jsonObject
    return replace("transaction", tx.replace("message", change(tx.getValue("message").jsonObject)))
}
private fun JsonObject.changeConfig(change: (JsonObject) -> JsonObject) = changeMessage {
    it.replace("transactionConfig", change(it.getValue("transactionConfig").jsonObject))
}

class FinalizedV1Test {
    private val fixture by lazy { v1HistoryRow(ActivityHarness().f.id) }
    private val entry by lazy { fixture.v1entry(ActivityHarness().f.id) }
    private fun checkRejected(result: JsonObject) {
        assertFails { verifiedDetail(entry, result, result) }
    }

    @Test fun kitTwoSignerOracleMatchesExactMessageAndAllSignatures() {
        val record = kitV1
        fun bytes(key: String) = Base64.getDecoder().decode(record.getValue(key).jsonPrimitive.content)
        val packet = bytes("bytesBase64")
        val expected = bytes("messageBase64")
        val raw = record.getValue("response")
        val response = if (raw is JsonPrimitive) Json.parseToJsonElement(raw.content).jsonObject else raw.jsonObject
        val result = response["result"]?.jsonObject ?: response
        val tx = result.getValue("transaction").jsonObject
        val fromJson = FinalizedV1.fromJson(tx)
        val parsed = FinalizedV1.read(packet)
        assertEquals(2, parsed.signatures.size)
        assertEquals(parsed.signatures, fromJson.signatures)
        assertEquals(parsed.config, fromJson.config)
        assertEquals(BigInteger("9007199254740993"), parsed.config.priorityFee)
        assertContentEquals(expected, parsed.message)
        assertContentEquals(expected, fromJson.message)
        assertTrue(parsed.steps.any { parsed.keys[it.program] == "ComputeBudget111111111111111111111111111111" })
        for (i in listOf(0, 1, 4, 10, expected.size - 1, expected.size, packet.lastIndex)) {
            val changed = packet.copyOf().also { it[i] = (it[i].toInt() xor 1).toByte() }
            assertFails { FinalizedV1.read(changed) }
        }
        assertNull(TransactionWire.parse(packet))
    }

    @Test fun rpcAgreementRetainsTotalPriorityFeeSeparatelyFromFeeCharged() = runBlocking<Unit> {
        val h = ActivityHarness()
        val scope = h.scope.copy(tab = ActivityTab.Squadron)
        val listing = buildJsonObject {
            put("signature", entry.signature)
            put("slot", entry.slot)
            put("blockTime", requireNotNull(entry.at) / 1000)
            put("confirmationStatus", "finalized")
            put("err", JsonNull)
        }
        h.account = { _, method, params ->
            when (method) {
                "getSignaturesForAddress" -> JsonArray(listOf(listing))
                "getTransaction" -> {
                    val options = params[1].jsonObject
                    assertEquals(JsonPrimitive(1), options["maxSupportedTransactionVersion"])
                    assertEquals(JsonPrimitive("finalized"), options["commitment"])
                    assertEquals(JsonPrimitive("json"), options["encoding"])
                    assertEquals(JsonPrimitive(entry.signature), params.first())
                    fixture
                }
                else -> error(method)
            }
        }
        val window = h.device.load(ActivityWindow(scope))
        val detail = h.device.detail(window, entry)
        assertEquals(HistoryVersion.V1, detail.version)
        assertEquals("9007199254740993", detail.config?.priorityFee.toString())
        assertEquals("9007199254745993", detail.fee.toString())
        val line = window.rows.single().withDetail(scope, detail)
        val rows = ActivityFilters().apply(listOf(line), emptyList(), emptyMap())
        val out = StringWriter()
        LedgerExport(scope, rows, LedgerFormat.JSON, window.coverage()).write(out)
        val row = Json.parseToJsonElement(out.toString()).jsonObject["rows"]!!.jsonArray.single().jsonObject
        assertEquals(JsonPrimitive("9007199254745993"), row["fee_lamports"])
        assertEquals(JsonPrimitive(entry.signature), row["transaction_signature"])
    }

    @Test fun unsignedFieldsStayExactAcrossNullZeroAndTheirMaximumValues() {
        val payer = WalletTestData.keyPair(250)
        val step = TransactionInstruction(SquadsPda.PROGRAM_ID, emptyList(), byteArrayOf(0))
        for (fee in listOf(null, BigInteger.ZERO, BigInteger.ONE.shiftLeft(64) - BigInteger.ONE)) {
            val max = if (fee == null) null else 4_294_967_295L
            val heap = if (fee == null) null else 262_144L
            val (packet, json) = v1Fixture(payer, listOf(step), fee, max, max, heap)
            val read = FinalizedV1.fromJson(json.getValue("transaction").jsonObject)
            assertContentEquals(packet.copyOf(packet.size - 64), read.message)
            assertEquals(V1Config(fee, max, max, heap), read.config)
        }
    }

    @Test fun wireCeilingIsSpecificToV1AndRejectsTrailingUnknownOrPartialFields() {
        val payer = WalletTestData.keyPair(781)
        fun build(size: Int) = v1Fixture(payer, listOf(
            TransactionInstruction(SquadsPda.PROGRAM_ID, emptyList(), ByteArray(size) { 4 }),
        ))
        val limit = 4096 - build(0).first.size
        val (packet, json) = build(limit)
        assertEquals(4096, packet.size)
        assertContentEquals(packet.copyOf(packet.size - 64),
            FinalizedV1.fromJson(json.getValue("transaction").jsonObject).message)
        val (tooLong, malformed) = build(limit + 1)
        assertFails { FinalizedV1.fromJson(malformed.getValue("transaction").jsonObject) }
        assertFails { FinalizedV1.read(tooLong) }
        val small = build(1).first
        assertFails { FinalizedV1.read(small + byteArrayOf(0)) }
        assertFails { FinalizedV1.read(small.copyOf(small.size - 1)) }
        for (mask in listOf(1, 2, 5, 6, 32, 127, 255)) {
            val changed = small.copyOf().also { it[4] = mask.toByte() }
            assertFails { FinalizedV1.read(changed) }
        }
        assertNull(TransactionWire.parse(packet))
    }

    @Test fun mismatchedVersionSignatureConfigAndInstructionsFailEvenAboveTwoToThe53() {
        val tx = fixture.getValue("transaction").jsonObject
        val changes = listOf(
            fixture.replace("version", JsonPrimitive(0)),
            fixture.changeConfig { it.replace("priorityFee", JsonPrimitive(9_007_199_254_740_992L)) },
            fixture.changeMessage { it.replace("instructions", JsonArray(emptyList())) },
            fixture.replace("transaction", tx.replace("signatures", JsonArray(listOf(JsonPrimitive(testSig(1)))))),
        )
        for (different in changes) {
            assertFailsWith<HistoryMismatch> { verifiedDetail(entry, fixture, different) }
            checkRejected(different)
        }
        assertFails { verifiedDetail(entry.copy(signature = testSig(7)), fixture, fixture) }
    }

    @Test fun malformedConfigsLookupsAndVersionsAreRejectedEvenWithProviderAgreement() {
        for (key in listOf("computeUnitLimit", "loadedAccountsDataSizeLimit", "priorityFee", "heapSize")) {
            checkRejected(fixture.changeConfig { JsonObject(it - key) })
            for (bad in listOf(JsonPrimitive("1"), JsonPrimitive(-1), JsonPrimitive(true), Json.parseToJsonElement("1.25"),
                Json.parseToJsonElement(if (key == "priorityFee") "18446744073709551616" else "4294967296"))) {
                checkRejected(fixture.changeConfig { it.replace(key, bad) })
            }
        }
        checkRejected(fixture.changeConfig { it.replace("unknown", JsonNull) })
        checkRejected(fixture.changeMessage { it.replace("transactionConfig", JsonNull) })
        checkRejected(fixture.changeMessage { it.replace("addressTableLookups", JsonArray(emptyList())) })
        checkRejected(fixture.changeMessage { it.replace("accountKeys", JsonArray(emptyList())) })
        checkRejected(fixture.replace("version", JsonPrimitive("1")))
        checkRejected(fixture.replace("version", JsonPrimitive(2)))
        checkRejected(JsonObject(fixture - "version"))
        val badLoad = buildJsonObject {
            put("writable", JsonArray(listOf(JsonPrimitive(entry.signature))))
            put("readonly", JsonArray(emptyList()))
        }
        checkRejected(fixture.replace("meta", fixture.getValue("meta").jsonObject.replace("loadedAddresses", badLoad)))
    }

    @Test fun aSmallValidV1StillCannotEnterWalletOrWebsiteSigning() = runBlocking<Unit> {
        val payer = WalletTestData.keyPair(437)
        val packet = v1Fixture(payer, listOf(TransactionInstruction(
            SquadsPda.PROGRAM_ID, listOf(AccountMeta(payer.address, true, true)), byteArrayOf(3),
        ))).first
        assertTrue(packet.size < 1232)
        assertEquals(payer.address, FinalizedV1.read(packet).keys.first())
        for (candidate in listOf(packet, packet.copyOf().also { it.fill(0, it.size - 64) })) {
            assertNull(TransactionWire.parse(candidate))
            assertFailsWith<BrowserRefusal> { BrowserPacket.read(candidate, Address(payer.address)) }
        }
    }

    @Test fun oldVersionsCannotSmuggleV1ConfigurationOrDisagreeOnTheDeclaration() {
        val h = ActivityHarness()
        val base = h.tx()
        val old = base.v1entry(h.f.id)
        val legacy = base.replace("version", JsonPrimitive("legacy"))
        assertEquals(HistoryVersion.V0, verifiedDetail(old, base, base).version)
        assertEquals(HistoryVersion.Legacy, verifiedDetail(old, legacy, legacy).version)
        assertFailsWith<HistoryMismatch> { verifiedDetail(old, base, legacy) }
        for (tx in listOf(base, legacy)) {
            for (config in listOf(JsonNull, buildJsonObject {})) {
                val malformed = tx.changeMessage { it.replace("transactionConfig", config) }
                assertFails { verifiedDetail(old, malformed, malformed) }
            }
        }
    }
}
