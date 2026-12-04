package opensquadron.chaincore.tx.execute

import java.nio.ByteBuffer
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.assertInstruction
import opensquadron.chaincore.tx.wire.assertTransaction
import opensquadron.chaincore.tx.wire.obj
import opensquadron.chaincore.tx.wire.tables
import opensquadron.chaincore.tx.wire.text
import opensquadron.chaincore.tx.wire.unhex
import opensquadron.chaincore.tx.wire.vectorCases
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class ExecuteBuilderTest {
    private val cases = vectorCases("tx").filter { it.text("name").startsWith("execute_v0_") }
    private val noTable = cases.single { it.text("name") == "execute_v0_0_tables" }.obj("input")

    private fun instruction(input: JsonObject, data: ByteArray = input.text("vaultTransactionDataHex").unhex(),
                            tables: List<AddressLookupTable> = input.tables()): TransactionInstruction =
        ExecuteBuilder.instruction(input.text("multisig"), input.text("transactionIndex"), input.text("member"), data, tables)

    @TestFactory fun instructionVectors(): List<DynamicTest> {
        val instructions = vectorCases("ix").filter { it.text("name").startsWith("vault_transaction_execute_") }
        assertEquals(4, instructions.size)
        return instructions.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            assertInstruction(case.obj("expected"), instruction(case.obj("input")))
        } }
    }

    @TestFactory fun transactionVectors(): List<DynamicTest> {
        assertEquals(4, cases.size, "Zero, one, two tables and ephemeral signer must all run")
        return cases.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            val input = case.obj("input")
            assertTransaction(case.obj("expected"), ExecuteBuilder.transaction(input.text("multisig"),
                input.text("transactionIndex"), input.text("member"), input.text("blockhash"),
                input.text("vaultTransactionDataHex").unhex(), input.tables()))
        } }
    }

    @Test fun suppliedTableOrderDoesNotChangeTheTransaction() {
        val case = cases.single { it.text("name") == "execute_v0_2_tables" }
        val input = case.obj("input")
        assertTransaction(case.obj("expected"), ExecuteBuilder.transaction(input.text("multisig"),
            input.text("transactionIndex"), input.text("member"), input.text("blockhash"),
            input.text("vaultTransactionDataHex").unhex(), input.tables().reversed()))
    }

    @Test fun derivedPdasAreNotOuterSigners() {
        val input = cases.single { it.text("name").endsWith("ephemeral") }.obj("input")
        val ix = instruction(input)
        val transaction = SquadsPda.transaction(input.text("multisig"), input.text("transactionIndex"))
        for (pda in listOf(SquadsPda.vault(input.text("multisig"), 0).pubkey, SquadsPda.ephemeral(transaction.pubkey, 0).pubkey)) {
            val meta = ix.accounts.single { it.pubkey == pda }
            assertFalse(meta.isSigner)
        }
        assertEquals(listOf(input.text("member")), ix.accounts.filter { it.isSigner }.map { it.pubkey })
    }

    @Test fun missingShortAndDuplicateTablesAreRefused() {
        val input = cases.single { it.text("name") == "execute_v0_2_tables" }.obj("input")
        val tables = input.tables()
        for (bad in listOf(emptyList(), tables.take(1), listOf(AddressLookupTable(tables[0].key, emptyList()), tables[1]), tables + tables[0])) {
            assertFailsWith<IllegalArgumentException> { instruction(input, tables = bad) }
        }
    }

    @Test fun mismatchedAndMalformedAccountsAreRefused() {
        val original = noTable.text("vaultTransactionDataHex").unhex()
        for (length in listOf(0, 7, 40, 72, 80, 83, 87, 92, original.size - 1))
            assertFailsWith<IllegalArgumentException>("truncated at $length") { instruction(noTable, original.copyOf(length)) }
        // Discriminator, embedded multisig/index, transaction/vault bumps, header and program index.
        for (offset in listOf(0, 8, 72, 80, 82, 87, 194)) {
            val changed = original.copyOf().also { it[offset] = (it[offset].toInt() xor 127).toByte() }
            assertFailsWith<IllegalArgumentException>("altered at $offset") { instruction(noTable, changed) }
        }
        val unbounded = original.copyOf().also { for (offset in 83..86) it[offset] = 255.toByte() }
        assertFailsWith<IllegalArgumentException> { instruction(noTable, unbounded) }
        assertFailsWith<IllegalArgumentException> { instruction(noTable, original + byteArrayOf(0)) }
    }

    @Test fun externalSignersArePreservedAndPhoneTransactionIsRefused() {
        val data = noTable.text("vaultTransactionDataHex").unhex()
        val external = Base58.encode(ByteArray(32) { 7 })
        // First stored key follows the fixed metadata, empty ephemeral Vec, header and key count.
        Base58.publicKey(external).copyInto(data, 94)
        assertEquals(listOf(noTable.text("member"), external), instruction(noTable, data).accounts.filter { it.isSigner }.map { it.pubkey })
        assertFailsWith<IllegalArgumentException> {
            ExecuteBuilder.transaction(noTable.text("multisig"), noTable.text("transactionIndex"),
                noTable.text("member"), noTable.text("blockhash"), data)
        }
    }

    @Test fun budgetAndVenuePreludePrecedeExecute() {
        val prelude = TransactionInstruction(SquadsPda.SYSTEM_PROGRAM,
            listOf(AccountMeta(noTable.text("member"))), byteArrayOf(99))
        val transaction = ExecuteBuilder.transaction(noTable.text("multisig"), noTable.text("transactionIndex"),
            noTable.text("member"), noTable.text("blockhash"), noTable.text("vaultTransactionDataHex").unhex(),
            computeUnits = 400000, heapBytes = 262144, microLamports = "9007199254740993", prelude = listOf(prelude))
        val message = ByteBuffer.wrap(transaction.message)
        fun length(): Int {
            var value = 0
            var shift = 0
            do {
                val byte = message.get().toInt() and 255
                value = value or ((byte and 127) shl shift)
                shift += 7
            } while ((byte and 128) != 0)
            return value
        }
        assertEquals(128, message.get().toInt() and 255)
        message.position(4) // v0 marker and three header bytes
        val keys = List(length()) { Base58.encode(ByteArray(32).also { message.get(it) }) }
        message.position(message.position() + 32) // recent blockhash
        val programs = mutableListOf<String>()
        val data = List(length()) {
            programs.add(keys[message.get().toInt() and 255])
            val accountCount = length()
            message.position(message.position() + accountCount)
            ByteArray(length()).also { message.get(it) }
        }
        assertEquals(listOf(ComputeBudget.PROGRAM_ID, ComputeBudget.PROGRAM_ID, ComputeBudget.PROGRAM_ID,
            SquadsPda.SYSTEM_PROGRAM, SquadsPda.PROGRAM_ID), programs)
        assertContentEquals("02801a0600".unhex(), data[0])
        assertContentEquals("0100000400".unhex(), data[1])
        assertContentEquals("030100000000002000".unhex(), data[2])
        assertContentEquals(byteArrayOf(99), data[3])
    }
}
