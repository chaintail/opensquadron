package opensquadron.chaincore.accounts

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.testsupport.VectorLoader
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs

class AccountsVectorTest {
    private val document = VectorLoader().load("squads/accounts.json")
    private val cases = document.getValue("cases") as JsonArray

    private fun JsonObject.text(field: String) = getValue(field).jsonPrimitive.content
    private fun input(case: JsonObject) = case.getValue("input").jsonObject
    private fun bytes(case: JsonObject): ByteArray {
        val hex = input(case).text("dataHex")
        require(hex.length % 2 == 0)
        return hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }
    private fun named(name: String) = cases.map { it.jsonObject }.single { it.text("name") == name }
    private fun decode(case: JsonObject, data: ByteArray = bytes(case)): StoredAccount =
        SquadsAccounts.decode(input(case).text("owner"), data, input(case).text("accountType"))

    @TestFactory
    fun `every SDK account vector matches every field`(): List<DynamicTest> = cases.map { element ->
        val case = element.jsonObject
        DynamicTest.dynamicTest(case.text("name")) {
            assertEquals(case.getValue("expected"), decode(case).toJson())
        }
    }

    @Test
    fun `oracle identity and coverage are explicit`() {
        assertEquals("vectors-v1", document.text("format"))
        assertEquals("@sqds/multisig@2.1.4", document.text("generatedBy"))
        assertEquals(SquadsAccounts.PROGRAM_ID, document.text("programId"))
        assertEquals(30, cases.size)
        assertEquals(setOf("Multisig", "Proposal", "VaultTransaction", "ConfigTransaction", "SpendingLimit",
            "Batch", "VaultBatchTransaction", "TransactionBuffer", "ProgramConfig"),
            cases.map { input(it.jsonObject).text("accountType") }.toSet())
    }

    @TestFactory
    fun `all truncated prefixes fail with a decoding error`(): List<DynamicTest> = cases.map { element ->
        val case = element.jsonObject
        DynamicTest.dynamicTest("truncated ${case.text("name")}") {
            val complete = bytes(case)
            for (length in complete.indices) {
                assertFailsWith<AccountDecodeException>("${case.text("name")} prefix $length") {
                    decode(case, complete.copyOf(length))
                }
            }
        }
    }

    @TestFactory
    fun `allocated trailing storage does not alter decoded fields`(): List<DynamicTest> = cases.map { element ->
        val case = element.jsonObject
        DynamicTest.dynamicTest("allocated ${case.text("name")}") {
            assertEquals(case.getValue("expected"), decode(case, bytes(case) + ByteArray(64) { 0xA5.toByte() }).toJson())
        }
    }

    @Test
    fun `owner discriminator and requested account type are mandatory guards`() {
        val case = named("multisig_rent_none")
        assertFailsWith<AccountDecodeException> { SquadsAccounts.decode("11111111111111111111111111111111", bytes(case)) }
        assertFailsWith<AccountDecodeException> { SquadsAccounts.decode("", byteArrayOf()) }
        assertFailsWith<AccountDecodeException> { decode(case, bytes(case).also { it[0] = (it[0].toInt() xor 1).toByte() }) }
        assertFailsWith<AccountDecodeException> { SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, bytes(case), "Proposal") }
        assertFailsWith<AccountDecodeException> { SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, bytes(case), "Unknown") }
        assertIs<MultisigAccount>(SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, bytes(case)))
    }

    @Test
    fun `unknown option status action and period tags fail closed`() {
        val positions = listOf(
            "multisig_rent_none" to 94,
            "proposal_active" to 48,
            "config_AddMember_0" to 85,
            "config_SetRentCollector_7" to 86,
            "config_AddSpendingLimit_4" to 159,
            "spending_limit_0" to 113,
        )
        for ((name, offset) in positions) {
            val case = named(name)
            assertFailsWith<AccountDecodeException>(name) { decode(case, bytes(case).also { it[offset] = 127 }) }
        }
    }

    @Test
    fun `malicious lengths are bounded before allocation in every vector shape`() {
        val positions = listOf(
            "multisig_rent_none" to 96,
            "proposal_draft" to 58,
            "vault_transaction_transfer_no_lookup" to 83,
            "vault_transaction_transfer_no_lookup" to 90,
            "vault_transaction_transfer_no_lookup" to 190,
            "vault_transaction_transfer_no_lookup" to 195,
            "vault_transaction_transfer_no_lookup" to 201,
            "vault_transaction_transfer_no_lookup" to 217,
            "config_AddMember_0" to 81,
            "spending_limit_0" to 131,
            "spending_limit_0" to 167,
        )
        for ((name, offset) in positions) {
            val case = named(name)
            for (length in listOf(0x7fffffff, Int.MIN_VALUE, -1)) {
                val data = bytes(case)
                ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).putInt(offset, length)
                assertFailsWith<AccountDecodeException>("$name length at $offset") { decode(case, data) }
            }
        }
    }

    @Test
    fun `integer boundaries retain their signedness and precision`() {
        val proposal = named("proposal_active")
        for (value in listOf(Long.MIN_VALUE, -1L, 0L, Long.MAX_VALUE)) {
            val data = bytes(proposal)
            ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).putLong(49, value)
            val status = assertIs<StoredProposalStatus.Active>(assertIs<ProposalAccount>(decode(proposal, data)).status)
            assertEquals(value.toString(), status.timestamp)
        }
        val multisig = named("multisig_rent_none")
        val data = bytes(multisig)
        ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).putInt(74, -1).putLong(78, -1)
        val record = assertIs<MultisigAccount>(decode(multisig, data))
        assertEquals(4294967295L, record.timeLock)
        assertEquals("18446744073709551615", record.transactionIndex)
        val spending = assertIs<SpendingLimitAccount>(decode(named("spending_limit_3")))
        assertEquals("18446744073709551615", spending.amount)
        assertEquals("9007199254740993", spending.remainingAmount)
    }

    @Test
    fun `config actions retain sequence across variable width variants`() {
        val variants = cases.map { it.jsonObject }.filter { input(it).text("accountType") == "ConfigTransaction" }
        val prefix = bytes(variants.first()).copyOf(85)
        ByteBuffer.wrap(prefix).order(ByteOrder.LITTLE_ENDIAN).putInt(81, variants.size)
        val data = variants.fold(prefix) { result, case -> result + bytes(case).drop(85).toByteArray() }
        val decoded = assertIs<ConfigTransactionAccount>(decode(variants.first(), data)).toJson()
        assertEquals(JsonArray(variants.flatMap { (it.getValue("expected").jsonObject.getValue("actions") as JsonArray).toList() }),
            decoded.getValue("actions"))
    }
}
