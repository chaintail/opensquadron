package com.opensquadron.app.feature.agents

import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.proposals.hasPair
import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import com.opensquadron.app.wallet.Ed25519
import com.opensquadron.app.wallet.TransactionWire
import java.util.Base64
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal data class ProvenProposal(val target: ProposalTarget, val payloadHash: String, val signature: Sig, val slot: Long)
internal data class FinalizedCreation(val slot: Long, val wire: String)

internal fun finalizedCreation(result: JsonElement): FinalizedCreation {
    val json = result.jsonObject
    require(json.getValue("meta").jsonObject.getValue("err") == JsonNull)
    val slot = json.getValue("slot").jsonPrimitive
    require(!slot.isString && slot.long in 1..9_007_199_254_740_991L)
    val transaction = json.getValue("transaction").jsonArray
    require(transaction.size == 2 && transaction.last() == JsonPrimitive("base64"))
    val encoded = transaction.first().jsonPrimitive
    require(encoded.isString && encoded.content.length in 1..1644)
    return FinalizedCreation(slot.long, encoded.content)
}

private data class Step(val program: String, val keys: List<String>, val data: ByteArray) {
    fun matches(expected: TransactionInstruction) = program == expected.programId &&
        keys == expected.accounts.map { it.pubkey } && data.contentEquals(expected.data)
}

/** The outer proposal creation has one payer, no outer lookup table and no vote or execution. */
private class CreationPacket(private val raw: ByteArray) {
    private var cursor = 0
    private fun next() = raw[cursor++].toInt() and 255
    private fun take(length: Int): ByteArray {
        require(length in 0..(raw.size - cursor))
        return raw.copyOfRange(cursor, cursor + length).also { cursor += length }
    }
    private fun compact(): Int {
        val low = next()
        if (low < 128) return low
        val high = next()
        require(high in 1..9)
        return (low and 127) + (high shl 7)
    }

    fun steps(): List<Step> {
        val v0 = raw[0].toInt() and 255 == 128
        if (v0) next()
        require(next() == 1 && next() == 0)
        val readonly = next()
        val keys = List(compact().also { require(it in 1..36) }) { Base58.encode(take(32)) }
        require(keys.toSet().size == keys.size && readonly in 1 until keys.size)
        take(32) // Recent blockhash, covered by the verified agent signature.
        val steps = List(compact().also { require(it in 2..4) }) {
            val program = next()
            require(program >= keys.size - readonly)
            val accounts = List(compact().also { require(it <= 7) }) { keys[next()] }
            Step(keys[program], accounts, take(compact()))
        }
        if (v0) require(compact() == 0)
        require(cursor == raw.size)
        val budgets = steps.dropLast(2)
        require(budgets.all {
            it.program == "ComputeBudget111111111111111111111111111111" && it.keys.isEmpty() &&
                (it.data.size == 5 && it.data.first().toInt() == 2 || it.data.size == 9 && it.data.first().toInt() == 3)
        })
        require(budgets.distinctBy { it.data.first() }.size == budgets.size)
        return steps.takeLast(2)
    }
}

/** A buffered final creation carries a six-zero placeholder. The full stored bytes are checked separately. */
private fun Step.matchesBuffer(direct: TransactionInstruction, size: Int): Boolean {
    if (program != direct.programId || keys.size != 7 || keys.take(5) != direct.accounts.map { it.pubkey } ||
        keys[6] != keys[2]) return false
    val discriminator = byteArrayOf(-34, 54, -107, 68, 87, -10, 48, -25)
    val expected = discriminator + direct.data.copyOfRange(8, 10) + byteArrayOf(6, 0, 0, 0) +
        ByteArray(6) + direct.data.copyOfRange(14 + size, direct.data.size)
    if (!data.contentEquals(expected)) return false
    val prefix = listOf("multisig".toByteArray(), Base58.address(keys[0]), "transaction_buffer".toByteArray(),
        Base58.address(keys[2]))
    return (0..255).any { index ->
        Pda.findProgramAddress(prefix + listOf(byteArrayOf(index.toByte())), SquadsPda.PROGRAM_ID).first == keys[5]
    }
}

internal fun expectedCreation(plan: InnerPlan, agent: Agent, index: U64, snapshot: VerifiedProposalSnapshot): TransactionInstruction {
    val ix = plan.instructions.map {
        TransactionInstruction(it.programId.value, it.keys.map { meta ->
            AccountMeta(meta.pubkey.value, meta.isSigner, meta.isWritable)
        }, Base64.getDecoder().decode(it.dataB64))
    }
    require(ix.isNotEmpty() && plan.vaultIndex in 0..255 && plan.ephemeralSigners in 0..255)
    // The builder uses no lookup tables when the inline form fits, even if the quote offered some.
    require(snapshot.lookupTables.map { it.key }.all { key -> plan.lookupTables.any { it.value == key } })
    return CreateBuilder.vaultTransactionCreate(
        agent.multisig.value, index.value, agent.key.value, ix, plan.vaultIndex.toInt(), snapshot.lookupTables,
        plan.ephemeralSigners.toInt(), memo = plan.memo,
    )
}

internal fun proveCreation(
    agent: Agent, run: Run, snapshot: VerifiedProposalSnapshot, a: FinalizedCreation, b: FinalizedCreation,
): ProvenProposal {
    val claim = requireNotNull(run.proposal)
    val plan = requireNotNull(run.selectedPlan)
    val proposal = snapshot.proposal
    val target = ProposalTarget(agent.multisig, claim.index)
    require(a == b && a.slot in 1..snapshot.slot)
    require(run.status == "proposed" && run.multisig == agent.multisig && agent.createdAt <= run.at)
    require(runIdPattern.matches(run.id) && plan.memo == "agent:${run.id}" && target.matches(proposal))
    require(plan.actions.isNotEmpty() && plan.actions == proposal.actions)
    require(proposal.hasPair() && agent.key == proposal.creator && proposal.vaultIndex == plan.vaultIndex &&
        proposal.kind == ProposalViewKind.V_vault && agent.key !in snapshot.voters && agent.key !in snapshot.executors)
    require(proposal.pdas.proposal.value == SquadsPda.proposal(agent.multisig.value, claim.index.value).pubkey &&
        proposal.pdas.transaction.value == SquadsPda.transaction(agent.multisig.value, claim.index.value).pubkey)

    val packet = Base64.getDecoder().decode(a.wire)
    require(packet.size in 1..1232 && Base64.getEncoder().encodeToString(packet) == a.wire)
    val wire = requireNotNull(TransactionWire.parse(packet))
    val signature = wire.signatures.single()
    require(Base58.encode(signature) == claim.signature.value && Base58.encode(wire.feePayer) == agent.key.value &&
        Ed25519.verify(wire.feePayer, wire.message, signature))
    val (create, propose) = CreationPacket(wire.message).steps()
    val expected = expectedCreation(plan, agent, claim.index, snapshot)
    val payload = snapshot.payload
    require(payload.isNotEmpty() && expected.data.size >= 14 + payload.size)
    val length = (0..3).sumOf { (expected.data[10 + it].toInt() and 255) shl (it * 8) }
    require(length == payload.size && expected.data.copyOfRange(14, 14 + length).contentEquals(payload))
    require(create.matches(expected) || create.matchesBuffer(expected, length))
    require(propose.matches(CreateBuilder.proposalCreate(agent.multisig.value, claim.index.value, agent.key.value)))
    return ProvenProposal(target, snapshot.payloadHashHex, claim.signature, a.slot)
}
