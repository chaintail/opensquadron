package opensquadron.chaincore.tx.create

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.tx.wire.*
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class MessageCodecTest {
    private val cases = vectorCases("message")

    @TestFactory fun messageVectors(): List<DynamicTest> {
        assertEquals(5, cases.size)
        return cases.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            val input = case.obj("input")
            val expected = case.obj("expected")
            val compiled = MessageCodec.compile(input.text("vault"),
                input.getValue("instructions").jsonArray.map { it.jsonObject.instruction() }, input.tables())
            val compact = expected.text("compactHex").unhex()
            val stored = expected.text("storedBorshHex").unhex()
            assertContentEquals(compact, MessageCodec.compact(compiled))
            assertContentEquals(stored, MessageCodec.storedBorsh(compiled))
            assertEquals(expected.obj("message"), Json.encodeToJsonElement(StoredMessage.serializer(), compiled))
            for (decoded in listOf(MessageCodec.decodeCompact(compact), MessageCodec.decodeStoredBorsh(stored))) {
                assertEquals(compiled, decoded)
                val resolved = MessageCodec.resolve(decoded, input.tables())
                val oracle = expected.getValue("resolvedInstructions").jsonArray
                assertEquals(oracle.size, resolved.size)
                oracle.zip(resolved).forEach { (ix, actual) -> assertInstruction(ix.jsonObject, actual) }
            }
        } }
    }

    @Test fun everyTruncatedPrefixAndTrailingBytesAreRefused() {
        for (case in cases) {
            val expected = case.obj("expected")
            for ((hex, decode) in listOf("compactHex" to MessageCodec::decodeCompact,
                "storedBorshHex" to MessageCodec::decodeStoredBorsh)) {
                val bytes = expected.text(hex).unhex()
                for (size in 0 until bytes.size) assertFailsWith<IllegalArgumentException>("${case.text("name")} $hex $size") {
                    decode(bytes.copyOf(size))
                }
                assertFailsWith<IllegalArgumentException> { decode(bytes + byteArrayOf(0)) }
            }
        }
    }

    @Test fun invalidHeadersIndexesAndLengthsAreRefused() {
        val original = cases.first().obj("expected").text("storedBorshHex").unhex()
        for (offset in listOf(0, 1, 2, 3)) {
            val bytes = original.copyOf().also { it[offset] = 255.toByte() }
            assertFailsWith<IllegalArgumentException> { MessageCodec.decodeStoredBorsh(bytes) }
        }
        val message = MessageCodec.decodeStoredBorsh(original)
        for (bad in listOf(message.copy(numSigners = 0, numWritableSigners = 1),
            message.copy(accountKeys = message.accountKeys + message.accountKeys.first()),
            message.copy(instructions = listOf(message.instructions.first().copy(programIdIndex = 255))),
            message.copy(instructions = listOf(message.instructions.first().copy(data = listOf(256)))),
            message.copy(instructions = List(256) { message.instructions.first() }))) {
            assertFailsWith<IllegalArgumentException> { MessageCodec.compact(bad) }
        }
        val input = cases.single { it.text("name") == "one_lookup_program_loaded" }.obj("input")
        val loaded = MessageCodec.compile(input.text("vault"),
            input.getValue("instructions").jsonArray.map { it.jsonObject.instruction() }, input.tables())
        for (tables in listOf(emptyList(), input.tables() + input.tables().first(),
            listOf(AddressLookupTable(input.tables().first().key, emptyList())))) {
            assertFailsWith<IllegalArgumentException> { MessageCodec.resolve(loaded, tables) }
        }
    }

    @Test fun fixedWidthSmallVecBoundaries() {
        val input = cases.first().obj("input")
        val ix = input.getValue("instructions").jsonArray.first().jsonObject.instruction()
        val data = ByteArray(65535) { it.toByte() }
        val message = MessageCodec.compile(input.text("vault"), listOf(TransactionInstruction(ix.programId, ix.accounts, data)))
        assertEquals(message, MessageCodec.decodeCompact(MessageCodec.compact(message)))
        assertFailsWith<IllegalArgumentException> {
            MessageCodec.compile(input.text("vault"), listOf(TransactionInstruction(ix.programId, ix.accounts, ByteArray(65536))))
        }
        assertFailsWith<IllegalArgumentException> { MessageCodec.compile(input.text("vault"), List(256) { ix }) }
    }
}
