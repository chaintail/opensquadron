package opensquadron.chaincore.tx.create

import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromJsonElement
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.tx.wire.assertInstruction
import opensquadron.chaincore.tx.wire.assertTransaction
import opensquadron.chaincore.tx.wire.obj
import opensquadron.chaincore.tx.wire.text
import opensquadron.chaincore.tx.wire.unhex
import opensquadron.chaincore.tx.wire.vectorCases
import org.junit.jupiter.api.Test

class GovernanceTransactionsTest {
    private val config = vectorCases("ix").single { it.text("name") == "config_transaction_create" }
    private val accounts = config.obj("input").obj("accounts")
    private val args = config.obj("input").obj("args").obj("args")
    private val actions = Json { classDiscriminator = "__kind" }
        .decodeFromJsonElement<List<StoredConfigAction>>(args.getValue("actions"))
    private val creator = accounts.text("creator")
    private val squadron = accounts.text("multisig")
    private val index = "9007199254740993"
    private val packet = vectorCases("tx").single { it.text("name") == "create_v0_with_create_key" }
    private val fields = packet.obj("input")
    private val hash = fields.text("blockhash")
    private val roster = listOf(
        MemberPermissions(Address(creator), true, true, true),
        MemberPermissions(Address((actions[1] as StoredConfigAction.RemoveMember).oldMember), false, true, true),
    )
    private fun formation(members: List<MemberPermissions> = roster, threshold: Int = 2, seconds: Long = 0L,
        vault: Boolean = false) = SquadronCreation(creator, fields.text("createKey"), fields.text("treasury"),
        members, threshold, seconds, vault)

    @Test fun completeConfigVectorAndSpendingLimitSeedsMatchSdk() {
        assertEquals(8, actions.size)
        assertInstruction(config.obj("expected"), ConfigBuilder.configTransactionCreate(squadron, index, creator,
            actions, accounts.text("rentPayer"), args.text("memo")))
        val pda = vectorCases("pda").single { it.text("name") == "spending_limit" }.obj("expected")
        val derived = GovernancePda.spendingLimit(squadron, fields.text("createKey"))
        assertEquals(pda.text("address"), derived.pubkey)
        assertEquals(pda.text("bump").toInt(), derived.bump)
        val program = vectorCases("pda").single { it.text("name") == "program_config" }.obj("expected")
        assertEquals(program.text("address"), GovernancePda.programConfig.pubkey)
        assertEquals(program.text("bump").toInt(), GovernancePda.programConfig.bump)
    }

    @Test fun configReviewCommitsAllActionsAndNeverVotes() {
        val mutable = actions.toMutableList()
        val order = ConfigProposal(squadron, index, creator, mutable)
        val envelope = GovernanceEnvelope(order, hash, 1000)
        val ready = envelope.prepared()
        mutable.clear()
        assertEquals(actions, order.actions)
        assertEquals(SignAction.V_config_create, order.intent().action)
        assertEquals(listOf("config_transaction_create", "proposal_create"), ready.squadsInstructions)
        assertEquals(listOf(creator), order.transaction(hash).requiredSigners)
        assertContentEquals(order.transaction(hash).wire, envelope.checkedWire(ready, creator, order.intent()))
        val shortened = ConfigProposal(squadron, index, creator, actions.dropLast(1))
        assertNull(envelope.checkedWire(ready, creator, shortened.intent()))
        assertNull(envelope.checkedWire(ready.copy(lastValidBlockHeight = 1001), creator, order.intent()))
        assertNull(envelope.checkedWire(ready, squadron, order.intent()))
    }

    @Test fun creationMessageAndReviewedBorshMatchIndependentSdkBytes() {
        val order = formation(roster.reversed())
        assertEquals(roster, order.members)
        assertEquals(squadron, order.multisig)
        assertTransaction(packet.obj("expected"), order.transaction(hash))
        val instruction = vectorCases("ix").single { it.text("name") == "multisig_create_v2_none" }
            .obj("expected").text("dataHex").unhex()
        assertContentEquals(instruction.copyOfRange(8, instruction.size - 1), order.shownPayload())
        assertNotEquals(order.intent(), formation(vault = true).intent())
        assertNotEquals(order.intent(), formation(seconds = 60).intent())
    }

    @Test fun envelopeAcceptsOnlyTheSecondSlotForCreationAndFreezesItsBytes() {
        val order = formation()
        val slot = packet.obj("expected").text("messageHex").unhex().copyOf(64)
        val signature = slot.copyOf()
        val envelope = GovernanceEnvelope(order, hash, 1000, slot)
        slot.fill(0)
        val bytes = envelope.wire()
        assertTrue(bytes.copyOfRange(1, 65).all { it.toInt() == 0 })
        assertContentEquals(signature, bytes.copyOfRange(65, 129))
        assertContentEquals(order.transaction(hash).message, bytes.copyOfRange(129, bytes.size))
        assertFailsWith<IllegalArgumentException> { GovernanceEnvelope(order, hash, 1000) }
        assertFailsWith<IllegalArgumentException> { GovernanceEnvelope(order, hash, 1000, ByteArray(64)) }
        assertFailsWith<IllegalArgumentException> { GovernanceEnvelope(ConfigProposal(squadron, index, creator,
            actions), hash, 1000, signature) }
    }

    @Test fun impossibleGovernanceAndMalformedAmountsAreRefusedLocally() {
        assertFailsWith<IllegalArgumentException> { formation(threshold = 3) }
        assertFailsWith<IllegalArgumentException> { formation(seconds = 7_776_001L) }
        assertFailsWith<IllegalArgumentException> { formation(roster + roster.first()) }
        assertFailsWith<IllegalArgumentException> { formation(roster.map { it.copy(execute = false) }) }
        val grant = actions.filterIsInstance<StoredConfigAction.AddSpendingLimit>().single()
        for (amount in listOf("0", "01", "-1", "18446744073709551616")) {
            assertFailsWith<IllegalArgumentException> { ConfigBuilder.payload(listOf(grant.copy(amount = amount))) }
        }
        assertFailsWith<IllegalArgumentException> { ConfigBuilder.payload(listOf(grant.copy(period = 4))) }
        assertFailsWith<IllegalArgumentException> { ConfigBuilder.payload(listOf(grant.copy(members = emptyList()))) }
    }
}
