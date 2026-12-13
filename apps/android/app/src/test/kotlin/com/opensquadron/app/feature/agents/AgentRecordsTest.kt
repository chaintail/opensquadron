package com.opensquadron.app.feature.agents

import com.opensquadron.app.feature.activity.HistoryVersion
import com.opensquadron.app.feature.activity.v1Fixture
import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import com.opensquadron.app.wallet.WalletTestData
import java.nio.file.Path
import java.util.Base64
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.wire.*
import org.junit.Test

internal object AgentFixtures {
    private val root = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")), "packages/contracts/fixtures")
    fun raw(name: String) = Json.parseToJsonElement(root.resolve(name).toFile().readText()).jsonObject
    val now = 1_796_390_000_000L
    val squad = ProposalFixtures.squad.multisig
    val member = ProposalFixtures.voter
    val wallet = WalletTestData.keyPair(1628)
    val agent = Agent(squad, Address(wallet.address), "Treasury watcher", "active", listOf("watch", "briefing"),
        "rule", "none", null, null, null, 2, U64("32100000"), now - 20_000_000)
    val pair = EndpointPair("https://mainnet-a.example", "https://mainnet-b.example")
    val scope = AgentScope(squad, member, pair)
    val roster = Roster(1000, 2, 3600, mapOf(member to 6, agent.key to 1))
    val record = raw("agentic/agent-run.json")
    val run by lazy { parseRun(record, squad, now) }
    val brief by lazy { parseBriefing(raw("core/v1-3/briefing.json").toString(), squad, now) }
    val signedPolicy by lazy {
        val fixture = raw("agentic/policy.json")
        val signer = WalletTestData.keyPair(1629)
        val message = "OpenSquadron policy\nmultisig: ${squad.value}\nversion: ${fixture["version"]}\nhash: ${fixture.getValue("hash").jsonPrimitive.content}"
        JsonObject(fixture + ("signedBy" to JsonPrimitive(signer.address)) +
            ("sig" to JsonPrimitive(Base58.encode(signer.sign(message.toByteArray())))))
    }
    val policy by lazy { parsePolicy(signedPolicy, squad) }
}

internal class Receipt(buffer: Boolean = false, extra: Boolean = false, v1: Boolean = false) {
    private val f = AgentFixtures
    val selected = requireNotNull(f.run.chosen)
    val index = requireNotNull(f.run.proposal).index
    val snapshot: VerifiedProposalSnapshot
    val run: Run
    val receipt: FinalizedCreation

    init {
        val squad = f.squad.value
        val agent = f.agent.key.value
        val vault = SquadsPda.vault(squad, 0).pubkey
        val send = CreateBuilder.solTransfer(vault, f.member.value, "123")
        val encode = Base64.getEncoder()
        val payload = MessageCodec.compact(MessageCodec.compile(vault, listOf(send), emptyList()))
        val pdas = ProposalViewPdas(Address(SquadsPda.transaction(squad, index.value).pubkey),
            Address(SquadsPda.proposal(squad, index.value).pubkey))
        val plan = requireNotNull(f.run.selectedPlan).copy(
            vaultIndex = 0, ephemeralSigners = 0, lookupTables = emptyList(),
            instructions = listOf(Ix(Address(send.programId), send.accounts.map {
                IxKey(Address(it.pubkey), it.isSigner, it.isWritable)
            }, encode.encodeToString(send.data))),
        )
        val view = ProposalFixtures.rows[5].copy(creator = f.agent.key, index = index, pdas = pdas,
            memo = null, vaultIndex = 0, innerMessageB64 = encode.encodeToString(payload), actions = plan.actions)
        snapshot = VerifiedProposalSnapshot(view, listOf(f.member), listOf(f.member), 0, 1000, payload,
            byteArrayOf(1), chainNowMs = f.now, readAtLocalMs = f.now)
        val direct = CreateBuilder.vaultTransactionCreate(squad, index.value, agent, listOf(send), memo = plan.memo)
        val create = if (!buffer) direct else {
            val address = Pda.findProgramAddress(listOf("multisig".toByteArray(), Base58.address(squad),
                "transaction_buffer".toByteArray(), Base58.address(agent), byteArrayOf(1)), SquadsPda.PROGRAM_ID).first
            val data = "de36954457f630e7".chunked(2).map { it.toInt(16).toByte() }.toByteArray() +
                byteArrayOf(0, 0, 6, 0, 0, 0) + ByteArray(6) + direct.data.drop(14 + payload.size).toByteArray()
            TransactionInstruction(SquadsPda.PROGRAM_ID, direct.accounts +
                listOf(AccountMeta(address, isWritable = true), AccountMeta(agent, true, true)), data)
        }
        val steps = listOf(create, CreateBuilder.proposalCreate(squad, index.value, agent)) +
            if (extra) listOf(send) else emptyList()
        val signed = if (v1) {
            val ignored = TransactionInstruction("ComputeBudget111111111111111111111111111111", emptyList(),
                byteArrayOf(2, 1, 0, 0, 0))
            v1Fixture(f.wallet, listOf(ignored) + steps).first
        } else {
            f.wallet.signTransaction(SolanaWire.v0(agent, f.member.value, steps).wire)
        }
        val signature = Sig(Base58.encode(if (v1) signed.takeLast(64).toByteArray() else signed.copyOfRange(1, 65)))
        run = f.run.copy(options = f.run.options.map { if (it.id == selected.id) it.copy(plan = plan) else it },
            proposal = ProposalClaim(index, signature))
        receipt = FinalizedCreation(900, encode.encodeToString(signed), if (v1) HistoryVersion.V1 else HistoryVersion.V0)
    }
}

class AgentRecordsTest {
    private val f = AgentFixtures

    @Test fun contractInputsAndRunIdentityAreVerifiedBeforeDisplay() {
        val actual = parseRun(f.record, f.squad, f.now, f.run.id)
        assertEquals("agent:${actual.id}", actual.selectedPlan?.memo)
        assertEquals(f.policy.hash, actual.policyHash)
        assertTrue(actual.inputs.isNotEmpty())
        assertFails { parseRun(f.record, f.member, f.now) }
        assertFails { parseRun(f.record, f.squad, f.now, "another") }
        assertFails { parseRun(f.record, f.squad, actual.at - 1) }
        assertFails { parseRun(JsonObject(f.record + ("inputs" to JsonArray(emptyList()))), f.squad, f.now) }
        assertFails { parseRun(JsonObject(f.record - "chosen"), f.squad, f.now) }
        assertFails { parseRun(JsonObject(f.record - "proposal"), f.squad, f.now) }
    }

    @Test fun policyHashAndSignatureBindTheDisplayedRulesAndSquadron() {
        assertTrue(f.policy.limits.isNotEmpty())
        assertFails { parsePolicy(f.signedPolicy, f.member) }
        assertFails { parsePolicy(JsonObject(f.signedPolicy + ("monthlySpendUsd" to JsonPrimitive("1"))), f.squad) }
        assertFails { parsePolicy(JsonObject(f.signedPolicy + ("signedBy" to JsonPrimitive(f.agent.key.value))), f.squad) }
    }

    @Test fun briefingRejectsForeignOrMismatchedProposalReferences() {
        val raw = f.raw("core/v1-3/briefing.json")
        assertTrue(f.brief.pending.isNotEmpty())
        assertFails { parseBriefing(raw.toString(), f.member, f.now) }
        val bad = f.brief.pending.first().copy(link = BriefingLinkProposal(transactionIndex = U64("999")))
        val changed = f.brief.copy(pending = listOf(bad))
        assertFails { parseBriefing(ContractJson.encodeToElement(changed).toString(), f.squad, f.now) }
    }

    @Test fun historyCursorsCannotRepeatOrReverseRecords() {
        val page = parseRuns(JsonArray(listOf(f.record)), f.squad, f.now, emptyList())
        assertEquals(listOf(f.run), page)
        assertFails { parseRuns(JsonArray(listOf(f.record)), f.squad, f.now, page) }
        val older = f.run.copy(id = "other", at = f.run.at - 1)
        assertFails { parseRuns(JsonArray(listOf(f.record)), f.squad, f.now, listOf(older)) }
    }

    @Test fun verifiedSignatureAndCompactBytesBindDirectAndBufferedCreation() {
        for (buffer in listOf(false, true)) with(Receipt(buffer)) {
            val proof = proveCreation(f.agent, run, snapshot, receipt, receipt)
            assertEquals(index, proof.target.index)
            assertEquals(snapshot.payloadHashHex, proof.payloadHash)
            assertEquals(f.squad, proof.target.multisig)
        }
    }

    @Test fun creatorRolePdasBytesAndBothFinalizedReadsMustAgree() = with(Receipt()) {
        fun fail(changed: Run = run, alternate: FinalizedCreation = receipt, first: FinalizedCreation = receipt,
                 actor: Agent = f.agent) {
            assertFails { proveCreation(actor, changed, snapshot, first, alternate) }
        }
        fail(actor = f.agent.copy(key = f.member))
        fail(alternate = receipt.copy(slot = 901))
        fail(changed = run.copy(multisig = f.member))
        fail(changed = run.copy(proposal = requireNotNull(run.proposal).copy(index = U64("5"))))
        fail(changed = run.copy(id = "another-run"))
        val altered = run.options.map { it.copy(plan = it.plan.copy(instructions = emptyList())) }
        fail(changed = run.copy(options = altered))
        fail(changed = run.copy(options = run.options.map { it.copy(plan = it.plan.copy(actions = emptyList())) }))
        val bytes = Base64.getDecoder().decode(receipt.wire).also { it[80] = (it[80].toInt() xor 1).toByte() }
        val tampered = receipt.copy(wire = Base64.getEncoder().encodeToString(bytes))
        fail(first = tampered, alternate = tampered)
        with(Receipt(extra = true)) {
            assertFails { proveCreation(f.agent, run, snapshot, receipt, receipt) }
        }
        Unit
    }

    @Test fun failedOrMalformedCreationResponsesAreNeverEvidence() {
        val sample = buildJsonObject {
            put("slot", 123)
            put("version", 0)
            put("meta", buildJsonObject { put("err", JsonNull) })
            put("transaction", buildJsonArray { add(Receipt().receipt.wire); add("base64") })
        }
        assertEquals(123L, finalizedCreation(sample).slot)
        assertFails { finalizedCreation(JsonObject(sample - "meta")) }
        assertFails { finalizedCreation(JsonObject(sample + ("slot" to JsonPrimitive("123")))) }
        assertFails { finalizedCreation(JsonObject(sample + ("meta" to buildJsonObject { put("err", "failed") }))) }
    }
}
