package com.opensquadron.app.feature.agents

import com.opensquadron.app.feature.members.verifiedRoster
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.proposals.hasPair
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.LiveSignChainGateway
import com.opensquadron.app.feature.sign.SignReadResult
import com.opensquadron.app.push.*
import com.opensquadron.app.wallet.MemberSignIn
import java.net.URI
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.tx.wire.SquadsPda

internal data class AgentScope(val squad: Address, val member: Address?, val pair: EndpointPair) {
    fun identity() = AlertScope(requireNotNull(member), squad, pair)
}

internal data class Roster(
    val slot: Long, val threshold: Int, val timeLock: Long, val permissions: Map<Address, Int>,
) {
    fun proposeOnly(agent: Agent) = permissions[agent.key] == 1 && agent.state != "notMember"
    fun permits(agent: Agent, scope: AgentScope): Boolean {
        val user = scope.member ?: return false
        return agent.multisig == scope.squad && user != agent.key && user in permissions && proposeOnly(agent)
    }
}

internal interface AgentSource {
    suspend fun roster(): Roster
    suspend fun agent(): Agent?
    suspend fun policy(): Policy?
    suspend fun authenticate(proof: MemberSignIn, valid: () -> Boolean): String
    suspend fun exchange(proof: MemberSignIn, signature: String): PushSession
    suspend fun history(session: PushSession, prior: List<Run>): List<Run>
    suspend fun run(session: PushSession, id: String): Run?
    suspend fun briefing(session: PushSession): Briefing?
    suspend fun pause(session: PushSession): Agent
    suspend fun proof(agent: Agent, run: Run): ProvenProposal
    suspend fun check(target: ProposalTarget)
}

internal class DeviceAgentSource(
    private val scope: AgentScope,
    private val bridge: MemberAlerts,
    private val rpc: RpcTransport = HttpRpcTransport(),
) : AgentSource {
    private val squad = scope.squad
    private val pair = scope.pair
    private val ids = AtomicLong()

    private suspend fun query(op: AgentRequest, session: PushSession? = null, id: String? = null): String? {
        require(bridge.trusted)
        if (session != null) require(session.scope == scope.identity())
        val (code, text) = AlertHttps.agent(squad, op, session, id)
        if (code == 404) {
            val expected = when (op) {
                AgentRequest.Agent -> "AGENT_NOT_FOUND"
                AgentRequest.Policy -> "POLICY_NOT_FOUND"
                AgentRequest.Run -> "RUN_NOT_FOUND"
                AgentRequest.Briefing -> "BRIEFING_NOT_FOUND"
                else -> error("Unexpected response")
            }
            val cause = Json.parseToJsonElement(text).jsonObject.getValue("error").jsonObject["code"]
            require(cause == JsonPrimitive(expected))
            return null
        }
        require(code == 200)
        return text
    }

    override suspend fun agent() = query(AgentRequest.Agent)?.let {
        withContext(Dispatchers.Default) { parseAgent(Json.parseToJsonElement(it).jsonObject, squad, System.currentTimeMillis()) }
    }

    override suspend fun policy() = query(AgentRequest.Policy)?.let {
        withContext(Dispatchers.Default) { parsePolicy(Json.parseToJsonElement(it).jsonObject, squad) }
    }

    override suspend fun roster(): Roster {
        val reader = DualTransferRpc(pair)
        reader.mainnet()
        val batch = reader.verified(listOf(squad.value), 0)
        val data = verifiedRoster(batch[squad.value], squad.value)
        val keys = data.members.map { Address(it.key) to it.permissions.mask }.toMap()
        require(keys.size == data.members.size)
        return Roster(batch.slot, data.threshold, data.timeLock, keys)
    }

    override suspend fun authenticate(proof: MemberSignIn, valid: () -> Boolean) =
        bridge.authenticateReview(scope.identity(), proof, valid)

    override suspend fun exchange(proof: MemberSignIn, signature: String) =
        HttpDeviceEndpoint().session(scope.identity(), proof, signature)

    override suspend fun history(session: PushSession, prior: List<Run>): List<Run> {
        val text = requireNotNull(query(AgentRequest.Runs, session, prior.lastOrNull()?.id))
        return withContext(Dispatchers.Default) {
            parseRuns(Json.parseToJsonElement(text).jsonArray, squad, System.currentTimeMillis(), prior)
        }
    }

    override suspend fun run(session: PushSession, id: String) = query(AgentRequest.Run, session, id)?.let {
        withContext(Dispatchers.Default) { parseRun(Json.parseToJsonElement(it).jsonObject, squad, System.currentTimeMillis(), id) }
    }

    override suspend fun briefing(session: PushSession) = query(AgentRequest.Briefing, session)?.let {
        withContext(Dispatchers.Default) { parseBriefing(it, squad, System.currentTimeMillis()) }
    }

    override suspend fun pause(session: PushSession): Agent {
        val text = requireNotNull(query(AgentRequest.Pause, session))
        return parseAgent(Json.parseToJsonElement(text).jsonObject, squad, System.currentTimeMillis())
    }

    private suspend fun snapshot(target: ProposalTarget) = run {
        require(target.multisig == squad && pair.problem() == null)
        val response = LiveSignChainGateway(pair.primary, pair.secondary, rpc)
            .readVerifiedProposal(squad, target.index)
        val snapshot = (response as SignReadResult.Success).snapshot
        val view = snapshot.proposal
        require(view.hasPair() && target.matches(view) && view.read.endpoints == listOf(pair.primary, pair.secondary))
        require(view.pdas.transaction.value == SquadsPda.transaction(squad.value, target.index.value).pubkey)
        require(view.pdas.proposal.value == SquadsPda.proposal(squad.value, target.index.value).pubkey)
        snapshot
    }

    override suspend fun check(target: ProposalTarget) {
        snapshot(target)
    }

    override suspend fun proof(agent: Agent, run: Run): ProvenProposal = coroutineScope {
        val claim = requireNotNull(run.proposal)
        val verified = snapshot(ProposalTarget(squad, claim.index))
        fun read(endpoint: String) = async(Dispatchers.IO) {
            runInterruptible {
                val id = JsonPrimitive(ids.incrementAndGet())
                val request = buildJsonObject {
                    put("jsonrpc", "2.0")
                    put("id", id)
                    put("method", "getTransaction")
                    put("params", buildJsonArray {
                        add(claim.signature.value)
                        add(buildJsonObject {
                            put("encoding", "base64")
                            put("commitment", "finalized")
                            put("maxSupportedTransactionVersion", 0)
                        })
                    })
                }
                val reply = Json.parseToJsonElement(rpc.post(URI(endpoint), request.toString())).jsonObject
                require(reply["jsonrpc"] == JsonPrimitive("2.0") && reply["id"] == id && "error" !in reply)
                finalizedCreation(reply.getValue("result"))
            }
        }
        val primary = read(pair.primary)
        val secondary = read(pair.secondary)
        val a = primary.await()
        val b = secondary.await()
        withContext(Dispatchers.Default) { proveCreation(agent, run, verified, a, b) }
    }
}
