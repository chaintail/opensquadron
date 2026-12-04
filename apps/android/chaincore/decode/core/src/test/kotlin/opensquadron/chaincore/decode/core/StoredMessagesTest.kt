package opensquadron.chaincore.decode.core

import java.util.Base64
import kotlinx.serialization.json.*
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.AddressLookupTable
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.*

class StoredMessagesTest {
    private val cases = VectorLoader().cases("squads/message.json").map { it.jsonObject }
    private fun JsonObject.text(name: String) = getValue(name).jsonPrimitive.content
    private fun bytes(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun tables(case: JsonObject) = case.getValue("input").jsonObject.getValue("lookupTables").jsonArray.map { item ->
        val table = item.jsonObject
        AddressLookupTable(table.text("key"), table.getValue("addresses").jsonArray.map { it.jsonPrimitive.content })
    }
    private fun message(case: JsonObject): StoredMessage = ContractJson.codec.decodeFromJsonElement(
        StoredMessage.serializer(), case.getValue("expected").jsonObject.getValue("message"))

    @TestFactory
    fun `Borsh and compact messages resolve every SDK field and instruction`(): List<DynamicTest> = cases.map { case ->
        DynamicTest.dynamicTest(case.text("name")) {
            val expected = case.getValue("expected").jsonObject
            val msg = message(case)
            for ((encoding, field) in listOf(StoredMessages.Encoding.BORSH to "storedBorshHex", StoredMessages.Encoding.COMPACT to "compactHex")) {
                val wire = bytes(expected.text(field))
                assertEquals(msg, StoredMessages.parse(wire, encoding))
                val decoded = StoredMessages.decompile(wire, tables(case), encoding)
                val actual = JsonArray(decoded.map { ix -> buildJsonObject {
                    put("programId", ix.programId.value)
                    put("accounts", ContractJson.encodeToElement(ix.keys))
                    put("dataHex", Base64.getDecoder().decode(ix.dataB64).hex())
                } })
                assertEquals(expected.getValue("resolvedInstructions"), actual)
                assertEquals(decoded, StoredMessages.decompile(msg, tables(case)))
            }
        }
    }

    @TestFactory
    fun `every truncated or extended stored encoding is rejected`(): List<DynamicTest> = cases.map { case ->
        DynamicTest.dynamicTest("bounds/${case.text("name")}") {
            val expected = case.getValue("expected").jsonObject
            for ((encoding, field) in listOf(StoredMessages.Encoding.BORSH to "storedBorshHex", StoredMessages.Encoding.COMPACT to "compactHex")) {
                val wire = bytes(expected.text(field))
                for (length in wire.indices) assertFailsWith<IllegalArgumentException>("$field prefix $length") {
                    StoredMessages.decompile(wire.copyOf(length), tables(case), encoding)
                }
                assertFailsWith<IllegalArgumentException> { StoredMessages.parse(wire + byteArrayOf(0), encoding) }
            }
        }
    }

    @Test
    fun `all writable lookups precede readonly lookups even when program IDs are loaded`() {
        val case = cases.single { it.text("name") == "two_lookups_mixed" }
        val msg = message(case)
        val lookups = tables(case)
        val result = StoredMessages.decompile(msg, lookups.reversed()) // supplied table order is irrelevant
        assertEquals(lookups[0].addresses[0], result[0].programId.value)
        assertEquals(lookups[1].addresses[1], result[1].programId.value)
        assertEquals(lookups[1].addresses[0], result[0].keys[3].pubkey.value)
        assertTrue(result[0].keys[3].isWritable)
        assertFalse(result[0].keys[2].isWritable)
        assertFalse(result[0].keys[2].isSigner)
    }

    @Test
    fun `missing duplicate and out-of-range tables never return a partial message`() {
        val case = cases.single { it.text("name") == "two_lookups_mixed" }
        val msg = message(case)
        val tables = tables(case)
        assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg) }
        assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg, tables.take(1)) }
        assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg, tables + tables[0]) }
        assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg.copy(addressTableLookups = msg.addressTableLookups + msg.addressTableLookups[0]), tables) }
        for (index in listOf(-1, 256, 200)) {
            val bad = msg.addressTableLookups[0].copy(writableIndexes = listOf(index))
            assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg.copy(addressTableLookups = listOf(bad)), tables) }
        }
        val overflow = msg.addressTableLookups[0].copy(writableIndexes = List(256) { 0 }, readonlyIndexes = emptyList())
        assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg.copy(addressTableLookups = listOf(overflow)), tables) }
        for (index in listOf(-1, 256, 200)) {
            val bad = msg.instructions[0].copy(programIdIndex = index)
            assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg.copy(instructions = listOf(bad)), tables) }
            assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(msg.copy(instructions = listOf(msg.instructions[0].copy(accountIndexes = listOf(index)))), tables) }
        }
    }

    @Test
    fun `header partitions readonly signers and writable nonsigners correctly`() {
        val keys = (1..5).map { n -> Base58.encode(ByteArray(32) { n.toByte() }) }
        val msg = StoredMessage(2, 1, 1, keys, listOf(StoredInstruction(4, (0..4).toList(), emptyList())), emptyList())
        val ix = StoredMessages.decompile(msg).single()
        assertEquals(listOf(true, true, false, false, false), ix.keys.map { it.isSigner })
        assertEquals(listOf(true, false, true, false, false), ix.keys.map { it.isWritable })
        for (bad in listOf(msg.copy(numSigners = -1), msg.copy(numSigners = 6), msg.copy(numWritableSigners = 3),
            msg.copy(numWritableNonSigners = 4), msg.copy(accountKeys = emptyList()), msg.copy(accountKeys = keys + keys[0]),
            msg.copy(instructions = listOf(msg.instructions[0].copy(data = listOf(256)))))) {
            assertFailsWith<IllegalArgumentException> { StoredMessages.decompile(bad) }
        }
        val wire = bytes(cases[0].getValue("expected").jsonObject.text("storedBorshHex"))
        for (i in 3..6) wire[i] = 255.toByte()
        assertFailsWith<IllegalArgumentException> { StoredMessages.parse(wire) }
    }

    @Test
    fun `stored transfer decodes directly into the signing action`() {
        val case = cases.single { it.text("name") == "transfer_no_lookup" }
        val decoded = createDecoderRegistry().decodeAll(StoredMessages.decompile(message(case)))
        val json = ContractJson.encodeToElement(decoded.actions).jsonArray.single().jsonObject
        assertEquals("9007199.254740993", json.getValue("amount").jsonPrimitive.content)
        assertEquals("transfer", json.getValue("kind").jsonPrimitive.content)
    }
}
