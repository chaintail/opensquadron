package opensquadron.chaincore.rpc

import opensquadron.chaincore.testsupport.VectorLoader
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.*

class PdaTest {
    @TestFactory
    fun sdkPdaVectors(): List<DynamicTest> = VectorLoader().cases("squads/pda.json").map { value ->
        val row = value.obj()
        DynamicTest.dynamicTest(row.field("name").text()) {
            val input = row.field("input").obj()
            val seeds = input.field("seedsHex").array().map { seed ->
                seed.text().chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            }
            val expected = row.field("expected").obj()
            val program = input.field("programId").text()
            val (address, bump) = Pda.findProgramAddress(seeds, program)
            assertEquals(expected.field("address").text(), address)
            assertEquals(expected.field("bump").natural().toInt(), bump)
            assertEquals(address, Pda.createProgramAddress(seeds + listOf(byteArrayOf(bump.toByte())), program))
            assertFalse(Pda.isOnCurve(Base58.address(address)))
            // Every skipped bump really was on curve, rather than silently swallowing another error.
            for (skipped in 255 downTo (bump + 1)) {
                assertFailsWith<Pda.OnCurveException> {
                    Pda.createProgramAddress(seeds + listOf(byteArrayOf(skipped.toByte())), program)
                }
            }
        }
    }

    @Test fun base58PreservesZerosAndHighBits() {
        assertEquals("", Base58.encode(byteArrayOf()))
        assertContentEquals(byteArrayOf(), Base58.decode(""))
        assertEquals("1111", Base58.encode(ByteArray(4)))
        assertContentEquals(ByteArray(4), Base58.decode("1111"))
        assertEquals("2g", Base58.encode(byteArrayOf(97)))
        assertEquals("a3gV", Base58.encode("bbb".toByteArray()))
        for (size in listOf(1, 2, 31, 32, 64, 256)) {
            val bytes = ByteArray(size) { ((it * 137 + 255) and 255).toByte() }
            assertContentEquals(bytes, Base58.decode(Base58.encode(bytes)))
            assertContentEquals(byteArrayOf(0, 0) + bytes, Base58.decode(Base58.encode(byteArrayOf(0, 0) + bytes)))
        }
    }

    @Test fun rejectsInvalidBase58AndWrongKeyLengths() {
        for (text in listOf("0", "O", "I", "l", " 1", "1\n", "é")) {
            assertFailsWith<IllegalArgumentException> { Base58.decode(text) }
        }
        assertFailsWith<IllegalArgumentException> { Base58.address("1".repeat(31)) }
        assertFailsWith<IllegalArgumentException> { Base58.address("z".repeat(44)) }
        assertFailsWith<IllegalArgumentException> { Base58.signature("1".repeat(63)) }
        assertContentEquals(ByteArray(32), Base58.address("1".repeat(32)))
    }

    @Test fun seedLimitsAndCurveEncodings() {
        val program = "11111111111111111111111111111111"
        assertFailsWith<IllegalArgumentException> { Pda.findProgramAddress(List(16) { byteArrayOf() }, program) }
        assertFailsWith<IllegalArgumentException> { Pda.createProgramAddress(List(17) { byteArrayOf() }, program) }
        assertFailsWith<IllegalArgumentException> { Pda.findProgramAddress(listOf(ByteArray(33)), program) }
        assertFailsWith<IllegalArgumentException> { Pda.createProgramAddress(listOf(ByteArray(33)), program) }
        assertFailsWith<IllegalArgumentException> { Pda.findProgramAddress(emptyList(), "bad") }
        assertFalse(Pda.isOnCurve(ByteArray(31)))
        assertTrue(Pda.isOnCurve(ByteArray(32))) // order-four point: subgroup membership is not required.
        assertTrue(Pda.isOnCurve(byteArrayOf(1) + ByteArray(31))) // identity
        assertFalse(Pda.isOnCurve((byteArrayOf(1) + ByteArray(31)).also { it[31] = 0x80.toByte() }))
        assertFalse(Pda.isOnCurve(ByteArray(32) { 0xff.toByte() }.also { it[0] = 0xed.toByte(); it[31] = 0x7f })) // y = p
        assertTrue(Pda.isOnCurve(ByteArray(32) { if (it == 31) 0x66 else if (it == 0) 0x58 else 0x66 }))
    }
}
