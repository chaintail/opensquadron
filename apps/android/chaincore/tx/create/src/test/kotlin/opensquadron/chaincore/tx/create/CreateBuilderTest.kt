package opensquadron.chaincore.tx.create

import java.util.Base64
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.execute.ExecuteBuilder
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.*
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CreateBuilderTest {
    private val messages = vectorCases("message")
    private val executeCase = vectorCases("tx").single { it.text("name") == "execute_v0_2_tables" }.obj("input")
    private val createCase = vectorCases("tx").single { it.text("name") == "create_v0_with_create_key" }
    private val create = createCase.obj("input")
    private val index = "9007199254740993"

    private fun members(args: JsonObject): List<MemberPermissions> = args.getValue("members").jsonArray.map {
        val member = it.jsonObject
        val mask = member.obj("permissions").getValue("mask").jsonPrimitive.int
        MemberPermissions(Address(member.text("key")), mask and 1 != 0, mask and 2 != 0, mask and 4 != 0)
    }

    @TestFactory fun instructionVectors(): List<DynamicTest> {
        val cases = vectorCases("ix").filter { it.text("name").startsWith("vault_transaction_create_") &&
            it.text("name") != "vault_transaction_create_from_buffer" ||
            it.text("name").startsWith("proposal_create_") || it.text("name").startsWith("multisig_create_v2_") ||
            it.text("name").startsWith("config_transaction_execute_") }
        assertEquals(11, cases.size)
        return cases.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            val input = case.obj("input")
            val accounts = input.obj("accounts")
            val name = case.text("name")
            val actual = when {
                name.startsWith("vault_transaction_create_") -> {
                    val message = messages.single { "vault_transaction_create_${it.text("name")}" == name }.obj("input")
                    CreateBuilder.vaultTransactionCreate(accounts.text("multisig"), index, accounts.text("creator"),
                        message.getValue("instructions").jsonArray.map { it.jsonObject.instruction() },
                        lookupTables = message.tables(), ephemeralSigners = message.getValue("ephemeralSignerBumps").jsonArray.size,
                        rentPayer = accounts.text("rentPayer"))
                }
                name.startsWith("proposal_create_") -> CreateBuilder.proposalCreate(accounts.text("multisig"), index,
                    accounts.text("creator"), accounts.text("rentPayer"), input.obj("args").obj("args").getValue("draft").jsonPrimitive.boolean)
                name.startsWith("multisig_create_v2_") -> {
                    val args = input.obj("args").obj("args")
                    CreateBuilder.multisigCreate(accounts.text("createKey"), accounts.text("creator"), accounts.text("treasury"),
                        args.getValue("threshold").jsonPrimitive.int, members(args), args.getValue("timeLock").jsonPrimitive.long,
                        args["rentCollector"]?.jsonPrimitive?.contentOrNull)
                }
                else -> ConfigExecuteBuilder.instruction(accounts.text("multisig"), index, accounts.text("member"),
                    accounts["rentPayer"]?.jsonPrimitive?.content, accounts["anchorRemainingAccounts"]?.jsonArray?.map {
                        val meta = it.jsonObject
                        AccountMeta(meta.text("pubkey"), meta.getValue("isSigner").jsonPrimitive.boolean,
                            meta.getValue("isWritable").jsonPrimitive.boolean)
                    } ?: emptyList())
            }
            assertInstruction(case.obj("expected"), actual)
        } }
    }

    @Test fun remainingTransactionVector() {
        assertTransaction(createCase.obj("expected"), CreateBuilder.multisigTransaction(create.text("createKey"),
            create.text("creator"), create.text("treasury"), create.getValue("threshold").jsonPrimitive.int,
            members(create), create.getValue("timeLock").jsonPrimitive.long, create.text("blockhash")))
        assertEquals(create.text("multisigPda"), CreateBuilder.multisigAddress(create.text("createKey")))
    }

    @TestFactory fun transferInstructionVectors(): List<DynamicTest> = listOf("system", "token", "token-2022").flatMap { set ->
        VectorLoader().cases("decode-core/$set.json").map { it.jsonObject }.filter {
            val builder = it.obj("input").text("builder")
            builder == "SystemProgram.transfer" || builder == "createTransferCheckedInstruction" &&
                "multiSigners" !in it.obj("input").obj("params")
        }.also { require(it.isNotEmpty()) }.map { case -> DynamicTest.dynamicTest("$set/${case.text("name")}") {
            val input = case.obj("input")
            val args = input.obj("params")
            val actual = if (set == "system") CreateBuilder.solTransfer(args.text("fromPubkey"), args.text("toPubkey"), args.text("lamports"))
            else CreateBuilder.splTransfer(args.text("owner"), args.text("source"), args.text("mint"), args.text("destination"),
                args.text("amount"), args.getValue("decimals").jsonPrimitive.int, args.text("programId"))
            val expected = input.obj("instruction")
            assertEquals(expected.text("programId"), actual.programId)
            assertEquals(expected.getValue("keys").jsonArray.map { key -> key.jsonObject.let {
                AccountMeta(it.text("pubkey"), it.getValue("isSigner").jsonPrimitive.boolean, it.getValue("isWritable").jsonPrimitive.boolean)
            } }, actual.accounts)
            assertContentEquals(Base64.getDecoder().decode(expected.text("dataB64")), actual.data)
        } }
    }.also { assertEquals(21, it.size, "Direct vault authority: five SOL and eight checked transfers per token program") }

    @Test fun transferProposalsAreAtomicAndOnlyRequireTheConnectedKey() {
        val multisig = create.text("multisigPda")
        val creator = create.text("creator")
        val vault = SquadsPda.vault(multisig, 0).pubkey
        val destination = create.text("treasury")
        val transfers = listOf(CreateBuilder.solTransfer(vault, destination, "18446744073709551615"),
            CreateBuilder.splTransfer(vault, creator, destination, create.text("createKey"), "9007199254740993", 6))
        for (transfer in transfers) {
            val expected = SolanaWire.v0(creator, create.text("blockhash"), listOf(
                CreateBuilder.vaultTransactionCreate(multisig, index, creator, listOf(transfer), memo = "承認"),
                CreateBuilder.proposalCreate(multisig, index, creator)))
            val actual = CreateBuilder.transferProposal(multisig, index, creator, create.text("blockhash"), transfer, memo = "承認")
            assertContentEquals(expected.wire, actual.wire)
            assertEquals(listOf(creator), actual.requiredSigners)
        }
        val wrongVault = CreateBuilder.solTransfer(creator, destination, "1")
        assertFailsWith<IllegalArgumentException> {
            CreateBuilder.transferProposal(multisig, index, creator, create.text("blockhash"), wrongVault)
        }
        val tokenMultisig = TransactionInstruction(CreateBuilder.TOKEN_PROGRAM,
            transfers[1].accounts.map { if (it.pubkey == vault) it.copy(isSigner = false) else it } +
                listOf(AccountMeta(creator, isSigner = true), AccountMeta(destination, isSigner = true)), transfers[1].data)
        assertFailsWith<IllegalArgumentException> {
            CreateBuilder.transferProposal(multisig, index, creator, create.text("blockhash"), tokenMultisig)
        }
        assertFailsWith<IllegalArgumentException> {
            CreateBuilder.transferProposal(multisig, index, creator, create.text("blockhash"), transfers.first(), memo = "x".repeat(1200))
        }
    }

    @Test fun combinedApprovalOrdersInstructionsAndTablesAndRejectsEveryNonzeroLock() {
        val input = executeCase
        val multisig = input.text("multisig"); val member = input.text("member"); val blockhash = input.text("blockhash")
        val data = input.text("vaultTransactionDataHex").unhex()
        val expected = SolanaWire.v0(member, blockhash, listOf(VoteBuilder.approve(multisig, index, member),
            ExecuteBuilder.instruction(multisig, index, member, data, input.tables())), input.tables())
        val actual = ApprovalExecutionBuilder.vault(multisig, index, member, blockhash, 0, data, input.tables().reversed())
        assertContentEquals(expected.wire, actual.wire)
        val config = ApprovalExecutionBuilder.config(multisig, index, member, blockhash, 0, rentPayer = member)
        assertContentEquals(SolanaWire.v0(member, blockhash, listOf(VoteBuilder.approve(multisig, index, member),
            ConfigExecuteBuilder.instruction(multisig, index, member, member))).wire, config.wire)
        for (lock in listOf(-1L, 1L, 900L, 4294967295L)) {
            assertFailsWith<IllegalArgumentException> { ApprovalExecutionBuilder.vault(multisig, index, member, blockhash, lock, data) }
            assertFailsWith<IllegalArgumentException> { ApprovalExecutionBuilder.config(multisig, index, member, blockhash, lock) }
        }
        assertFailsWith<IllegalArgumentException> {
            ApprovalExecutionBuilder.vault(multisig, index, member, blockhash, 0, data, input.tables(),
                prelude = listOf(VoteBuilder.approve(multisig, index, member)))
        }
        assertFailsWith<IllegalArgumentException> {
            ConfigExecuteBuilder.transaction(multisig, index, member, blockhash, create.text("creator"))
        }
    }

    @Test fun invalidAmountsAndCreationParametersFailLocally() {
        val key = create.text("creator")
        for (amount in listOf("-1", "01", "1.0", "18446744073709551616")) {
            assertFailsWith<IllegalArgumentException> { CreateBuilder.solTransfer(key, key, amount) }
            assertFailsWith<IllegalArgumentException> { CreateBuilder.splTransfer(key, key, key, key, amount, 6) }
        }
        for (decimals in listOf(-1, 256)) assertFailsWith<IllegalArgumentException> {
            CreateBuilder.splTransfer(key, key, key, key, "1", decimals)
        }
        assertFailsWith<IllegalArgumentException> { CreateBuilder.splTransfer(key, key, key, key, "1", 6, key) }
        for (threshold in listOf(0, 3, 65536)) assertFailsWith<IllegalArgumentException> {
            CreateBuilder.multisigCreate(create.text("createKey"), key, key, threshold, members(create), 0)
        }
        for (lock in listOf(-1L, 4294967296L)) assertFailsWith<IllegalArgumentException> {
            CreateBuilder.multisigCreate(create.text("createKey"), key, key, 2, members(create), lock)
        }
        for (badMembers in listOf(emptyList(), members(create) + members(create).first())) assertFailsWith<IllegalArgumentException> {
            CreateBuilder.multisigCreate(create.text("createKey"), key, key, 2, badMembers, 0)
        }
    }
}
