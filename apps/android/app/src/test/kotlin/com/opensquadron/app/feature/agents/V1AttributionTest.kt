package com.opensquadron.app.feature.agents

import com.opensquadron.app.feature.activity.HistoryVersion
import com.opensquadron.app.feature.activity.kitV1
import com.opensquadron.app.wallet.TransactionWire
import java.util.Base64
import kotlin.test.*
import kotlinx.serialization.json.*
import org.junit.Test

class V1AttributionTest {
    private fun response(receipt: FinalizedCreation, version: JsonPrimitive = JsonPrimitive(1)): JsonObject =
        buildJsonObject {
            put("slot", receipt.slot)
            put("version", version)
            put("meta", buildJsonObject { put("err", JsonNull) })
            put("transaction", buildJsonArray { add(receipt.wire); add("base64") })
        }

    @Test fun exactDirectAndBufferedSignedV1CreationMatchesTheVerifiedProposalAndAgent() {
        for (buffered in listOf(false, true)) with(Receipt(buffer = buffered, v1 = true)) {
            val record = response(receipt)
            val a = finalizedCreation(record)
            val b = finalizedCreation(Json.parseToJsonElement(record.toString()))
            assertEquals(receipt, a)
            val proof = proveCreation(AgentFixtures.agent, run, snapshot, a, b)
            assertEquals(index, proof.target.index)
            assertEquals(snapshot.payloadHashHex, proof.payloadHash)
            assertEquals(run.proposal!!.signature, proof.signature)
            assertNull(TransactionWire.parse(Base64.getDecoder().decode(a.wire)))
        }
    }

    @Test fun conflictingOrFalseDeclarationDoesNotReinterpretTheSameBytes() {
        for (v1 in listOf(false, true)) with(Receipt(v1 = v1)) {
            for (other in HistoryVersion.entries.filter { it != receipt.version }) {
                val different = receipt.copy(version = other)
                assertFails { proveCreation(AgentFixtures.agent, run, snapshot, receipt, different) }
                assertFails { proveCreation(AgentFixtures.agent, run, snapshot, different, different) }
            }
            val record = response(receipt)
            for (invalid in listOf(JsonNull, JsonPrimitive("1"), JsonPrimitive(-1), JsonPrimitive(2))) {
                assertFails { finalizedCreation(JsonObject(record + ("version" to invalid))) }
            }
            assertFails { finalizedCreation(JsonObject(record - "version")) }
            assertFails { finalizedCreation(JsonObject(record + ("transactionConfig" to JsonNull))) }
        }
    }

    @Test fun alteredFeeConfigSignatureAndTrailingBytesAreRejectedByBothReads() {
        val f = Receipt(v1 = true)
        val receipt = f.receipt
        val bytes = Base64.getDecoder().decode(receipt.wire)
        val fee = 42 + 32 * (bytes[41].toInt() and 255)
        for (i in listOf(4, 10, fee, fee + 7, fee + 12, bytes.lastIndex)) {
            val changed = bytes.copyOf().also { it[i] = (it[i].toInt() xor 1).toByte() }
            val invalid = receipt.copy(wire = Base64.getEncoder().encodeToString(changed))
            assertFails { proveCreation(AgentFixtures.agent, f.run, f.snapshot, receipt, invalid) }
            assertFails { proveCreation(AgentFixtures.agent, f.run, f.snapshot, invalid, invalid) }
        }
        for (invalid in listOf(bytes.copyOf(bytes.size - 1), bytes + byteArrayOf(1), ByteArray(4097))) {
            val failed = receipt.copy(wire = Base64.getEncoder().encodeToString(invalid))
            assertFails { proveCreation(AgentFixtures.agent, f.run, f.snapshot, failed, failed) }
        }
        val loaded = buildJsonObject {
            put("err", JsonNull)
            put("loadedAddresses", buildJsonObject {
                put("writable", JsonArray(listOf(JsonPrimitive(AgentFixtures.squad.value))))
                put("readonly", JsonArray(emptyList()))
            })
        }
        assertFails { finalizedCreation(JsonObject(response(receipt) + ("meta" to loaded))) }
    }

    @Test fun unrelatedSignaturesAndAnExtraActionNeverCreateAgentAttribution() {
        val f = Receipt(v1 = true)
        val extra = Receipt(extra = true, v1 = true)
        assertFails { proveCreation(AgentFixtures.agent, extra.run, extra.snapshot, extra.receipt, extra.receipt) }
        val unrelated = f.receipt.copy(wire = kitV1.getValue("bytesBase64").jsonPrimitive.content)
        assertFails { proveCreation(AgentFixtures.agent, f.run, f.snapshot, unrelated, unrelated) }
    }
}
