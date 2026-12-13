package opensquadron.chaincore.tx.wire

import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class WireTest {
    @TestFactory fun transactionWire(): List<DynamicTest> = vectorCases("tx").map { case ->
        DynamicTest.dynamicTest(case.text("name")) {
            val input = case.obj("input")
            val instructions = input.getValue("instructions").jsonArray.map { it.jsonObject.instruction() }
            // The multisig-create vector names its fee payer `creator`, the first required signer.
            val feePayer = if ("feePayer" in input) input.text("feePayer") else input.text("creator")
            val result = if (case.obj("expected").text("version") == "legacy")
                SolanaWire.legacy(feePayer, input.text("blockhash"), instructions)
            else SolanaWire.v0(feePayer, input.text("blockhash"), instructions, input.tables())
            assertTransaction(case.obj("expected"), result)
        }
    }

    @TestFactory fun pdaVectors(): List<DynamicTest> {
        val derivations = setOf("getTransactionPda", "getProposalPda", "getVaultPda", "getEphemeralSignerPda", "getBatchTransactionPda")
        val cases = vectorCases("pda").filter { it.obj("input").text("derivation") in derivations }
        assertEquals(16, cases.size)
        return cases.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            val input = case.obj("input")
            val args = input.obj("parameters")
            val actual = when (input.text("derivation")) {
                "getTransactionPda" -> SquadsPda.transaction(args.text("multisigPda"), args.text("index"))
                "getProposalPda" -> SquadsPda.proposal(args.text("multisigPda"), args.text("transactionIndex"))
                "getBatchTransactionPda" -> SquadsPda.batchTransaction(
                    args.text("multisigPda"), args.text("batchIndex"), args.getValue("transactionIndex").jsonPrimitive.long,
                )
                "getVaultPda" -> SquadsPda.vault(args.text("multisigPda"), args.getValue("index").jsonPrimitive.int)
                else -> SquadsPda.ephemeral(args.text("transactionPda"), args.getValue("ephemeralSignerIndex").jsonPrimitive.int)
            }
            assertEquals(case.obj("expected").text("address"), actual.pubkey)
            assertEquals(case.obj("expected").getValue("bump").jsonPrimitive.int, actual.bump)
        } }
    }

    @TestFactory fun computeBudgetVectors(): List<DynamicTest> = vectorCases("ix").filter {
        it.text("name") in setOf("compute_unit_limit", "request_heap_frame")
    }.map { case -> DynamicTest.dynamicTest(case.text("name")) {
        val args = case.obj("input").obj("args")
        val actual = if (case.text("name") == "compute_unit_limit") ComputeBudget.unitLimit(args.getValue("units").jsonPrimitive.int)
            else ComputeBudget.heapFrame(args.getValue("bytes").jsonPrimitive.int)
        assertInstruction(case.obj("expected"), actual)
    } }

    @Test fun exactBoundaries() {
        for (ordinal in listOf(-1L, 0L, 4_294_967_296L)) {
            assertFailsWith<IllegalArgumentException> { SquadsPda.batchTransaction("1".repeat(32), "1", ordinal) }
        }
        assertContentEquals(byteArrayOf(127), shortVec(127))
        assertContentEquals(byteArrayOf(128.toByte(), 1), shortVec(128))
        assertContentEquals(byteArrayOf(255.toByte(), 255.toByte(), 3), shortVec(65535))
        for (value in listOf(-1, 65536)) assertFailsWith<IllegalArgumentException> { shortVec(value) }
        assertContentEquals("03ffffffffffffffff".unhex(), ComputeBudget.unitPrice("18446744073709551615").data)
        for (value in listOf("-1", "01", "1.0", "18446744073709551616"))
            assertFailsWith<IllegalArgumentException> { ComputeBudget.unitPrice(value) }
        for (units in listOf(0, 1_400_001)) assertFailsWith<IllegalArgumentException> { ComputeBudget.unitLimit(units) }
        for (bytes in listOf(32767, 32769, 263168)) assertFailsWith<IllegalArgumentException> { ComputeBudget.heapFrame(bytes) }
        for (key in listOf("", "0", "1".repeat(31), "1".repeat(33)))
            assertFailsWith<IllegalArgumentException> { Base58.publicKey(key) }
        assertEquals("1".repeat(32), Base58.encode(ByteArray(32)))
    }

    @Test fun packetAndAccountLimits() {
        val input = vectorCases("tx").first().obj("input")
        val oversized = TransactionInstruction(SquadsPda.PROGRAM_ID, emptyList(), ByteArray(1232))
        assertFailsWith<IllegalArgumentException> {
            SolanaWire.v0(input.text("feePayer"), input.text("blockhash"), listOf(oversized))
        }
        val keys = List(257) { index -> AccountMeta(Base58.encode(ByteArray(32).also {
            it[0] = index.toByte(); it[1] = (index ushr 8).toByte()
        })) }
        assertFailsWith<IllegalArgumentException> {
            SolanaWire.v0(input.text("feePayer"), input.text("blockhash"),
                listOf(TransactionInstruction(SquadsPda.PROGRAM_ID, keys, byteArrayOf())))
        }
    }

    @Test fun inputsCannotMutateEncodedBytes() {
        val bytes = byteArrayOf(1)
        val ix = TransactionInstruction(SquadsPda.PROGRAM_ID, emptyList(), bytes)
        bytes[0] = 2
        ix.data[0] = 3
        assertContentEquals(byteArrayOf(1), ix.data)
    }
}
