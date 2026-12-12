package com.opensquadron.app.feature.agents

import com.opensquadron.app.wallet.Ed25519
import java.security.MessageDigest
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58

internal data class Agent(
    val multisig: Address, val key: Address, val label: String, val state: String,
    val duties: List<String>, val mode: String, val provider: String, val model: String?,
    val lastRunId: String?, val lastRunAt: Long?, val proposals: Long, val rent: U64, val createdAt: Long,
)

internal data class Policy(
    val version: Long, val hash: String, val signedBy: Address, val limits: List<Pair<String, String>>,
    val programs: List<Address>?, val mayPropose: Boolean, val perDay: Long, val actions: List<String>,
)

internal data class RunInput(val name: String, val reading: ReadingString)
internal data class Evaluation(val rule: String, val state: String, val current: Exact, val limit: Exact, val onChain: Boolean)
internal data class Option(val id: String, val summary: String, val plan: InnerPlan, val effect: Map<String, Exact>)
internal data class Choice(val id: String, val by: String, val reason: String, val model: String?)
internal data class ProposalClaim(val index: U64, val signature: Sig)
internal data class Run(
    val id: String, val multisig: Address, val at: Long, val status: String, val trigger: String,
    val policyHash: String, val inputsHash: String, val inputs: List<RunInput>, val evaluations: List<Evaluation>,
    val options: List<Option>, val chosen: Choice?, val proposal: ProposalClaim?, val error: String?,
) {
    val selectedPlan get() = options.singleOrNull { it.id == chosen?.id }?.plan
}

internal val runIdPattern = Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
private val optionPattern = Regex("[a-z0-9][a-z0-9._-]{0,63}")
private val shaPattern = Regex("[a-f0-9]{64}")
private const val SAFE = 9_007_199_254_740_991L

private fun JsonElement.canonical(): String = when (this) {
    is JsonArray -> joinToString(",", "[", "]") { it.canonical() }
    is JsonObject -> keys.sorted().joinToString(",", "{", "}") { "${JsonPrimitive(it)}:${getValue(it).canonical()}" }
    is JsonPrimitive -> if (isString || this == JsonNull || booleanOrNull != null) toString()
        else long.also { require(it in -SAFE..SAFE) }.toString()
}

internal fun agentHash(element: JsonElement): String =
    MessageDigest.getInstance("SHA-256").digest(element.canonical().toByteArray()).joinToString("") { "%02x".format(it) }

private fun JsonObject.text(key: String, max: Int = 256): String =
    getValue(key).jsonPrimitive.also { require(it.isString && it.content.length in 1..max) }.content

private fun JsonObject.optional(key: String) = if (containsKey(key)) text(key) else null
private fun JsonObject.id(key: String) = text(key).also { require(runIdPattern.matches(it)) }
private fun JsonObject.number(key: String, max: Long = SAFE, min: Long = 0) =
    getValue(key).jsonPrimitive.also { require(!it.isString) }.long.also { require(it in min..max) }
private fun JsonObject.flag(key: String) = getValue(key).jsonPrimitive.also { require(!it.isString) }.boolean
private fun JsonObject.address(key: String) = Address(text(key)).also { Base58.address(it.value) }
private fun JsonObject.u64(key: String) = U64(text(key)).also { it.value.toULong() }
private fun JsonObject.digest(key: String) = text(key).also { require(shaPattern.matches(it)) }
private fun JsonObject.oneOf(key: String, vararg options: String) = text(key).also { require(it in options) }
private fun JsonObject.list(key: String) = getValue(key).jsonArray.also { require(it.size <= 512) }
private fun JsonObject.enums(key: String, vararg options: String) = list(key).map { item ->
    item.jsonPrimitive.also { require(it.isString && it.content in options) }.content
}.also { require(it.size == it.distinct().size) }

internal fun parseAgent(json: JsonObject, squad: Address, now: Long): Agent = with(json) {
    val key = address("key")
    require(address("multisig") == squad && key != squad)
    val created = number("createdAt", now)
    Agent(squad, key, text("label", 64), oneOf("state", "active", "paused", "notMember"),
        enums("duties", "watch", "audit", "briefing"), oneOf("mode", "rule", "model"),
        oneOf("provider", "none", "openai-compatible", "anthropic"), optional("model"),
        get("lastRunId")?.let { id("lastRunId") }, get("lastRunAt")?.let { number("lastRunAt", now, created) },
        number("proposalsCreated"), u64("rentLamports"), created)
}

/** Match policyHashInput and policySigningMessage in the shared agentic contract. */
internal fun parsePolicy(json: JsonObject, squad: Address): Policy = with(json) {
    val hash = digest("hash")
    val version = number("version", min = 1)
    val signer = address("signedBy")
    val body = JsonObject(json - setOf("hash", "signedBy", "sig"))
    require(hash == agentHash(body))
    val message = "OpenSquadron policy\nmultisig: ${squad.value}\nversion: $version\nhash: $hash"
    require(Ed25519.verify(Base58.address(signer.value), message.toByteArray(), Base58.signature(text("sig"))))
    val limits = buildList {
        add("Monthly spend" to "${Exact(text("monthlySpendUsd")).value} USD")
        add("Minimum runway" to "${number("minRunwayMonths", 120)} months")
        add("Maximum per asset" to "${number("maxSingleAssetPct", 100, 1)}%")
        add("Maximum execution discount" to "${number("maxExecutionDiscountBps", 10_000)} bps")
        add("Maximum provider spread" to "${number("maxProviderSpreadBps", 10_000)} bps")
        add("Maximum pool impact" to "${number("maxPoolImpactBps", 10_000)} bps")
        add("Maximum leverage" to "${Exact(text("maxLeverage")).value}×")
        list("hedgeBandPct").forEach {
            val band = it.jsonObject
            val low = band.number("min", 100)
            add("Hedge · ${band.text("symbol", 16)}" to "$low–${band.number("max", 100, low)}%")
        }
    }
    val allowed = get("allowedPrograms")?.let { list("allowedPrograms").map {
        require(it.jsonPrimitive.isString)
        Address(it.jsonPrimitive.content).also { key -> Base58.address(key.value) }
    } }
    val agent = getValue("agent").jsonObject
    Policy(version, hash, signer, limits, allowed, agent.flag("mayPropose"), agent.number("maxProposalsPerDay", 100),
        agent.enums("actions", "swap", "hedge", "alert"))
}

private fun parseOption(item: JsonObject): Option = with(item) {
    val id = text("id").also { require(optionPattern.matches(it)) }
    val plan = ContractJson.decode<InnerPlan>("InnerPlan", getValue("plan").toString())
    val effect = getValue("effect").jsonObject
    Option(id, text("summary", 280), plan, effect.mapValues { (k, _) ->
        require(k.isNotEmpty())
        Exact(effect.text(k))
    })
}

internal fun parseRun(json: JsonObject, squad: Address, now: Long, expected: String? = null): Run = with(json) {
    val id = id("runId")
    require(address("multisig") == squad && (expected == null || expected == id))
    val status = oneOf("status", "advised", "proposed", "refused-by-guard", "error")
    val inputsHash = digest("inputsHash")
    val inputs = list("inputs")
    require(agentHash(inputs) == inputsHash)
    val readings = inputs.map {
        val raw = it.jsonObject
        RunInput(raw.text("name", 128), ContractJson.decode("ReadingString", JsonObject(raw - "name").toString()))
    }
    val evaluations = list("evaluations").map {
        val row = it.jsonObject
        Evaluation(row.text("rule"), row.oneOf("state", "pass", "breach"),
            Exact(row.text("current")), Exact(row.text("limit")), row.flag("onChain"))
    }
    val options = list("options").map { parseOption(it.jsonObject) }
    require(options.distinctBy { it.id }.size == options.size)
    val chosen = get("chosen")?.jsonObject?.let {
        Choice(it.text("id"), it.oneOf("by", "model", "rule"), it.text("reason", 1000), it.optional("model"))
    }
    require(chosen == null || options.any { it.id == chosen.id })
    val claim = get("proposal")?.jsonObject?.let {
        val signature = Sig(it.text("sig"))
        Base58.signature(signature.value)
        ProposalClaim(it.u64("index"), signature)
    }
    require((status == "proposed") == (claim != null) && (claim == null || chosen != null))
    Run(id, squad, number("at", now), status, text("trigger", 128), digest("policyHash"), inputsHash, readings,
        evaluations, options, chosen, claim, get("error")?.let { text("error", 4096) })
}

internal fun parseRuns(json: JsonArray, squad: Address, now: Long, prior: List<Run>): List<Run> {
    require(json.size <= 10)
    val page = json.map { parseRun(it.jsonObject, squad, now) }
    val combined = prior + page
    require(combined.distinctBy { it.id }.size == combined.size)
    require(combined.zipWithNext().all { (a, b) -> a.at >= b.at })
    return combined
}

internal fun parseBriefing(raw: String, squad: Address, now: Long): Briefing =
    ContractJson.decode<Briefing>("Briefing", raw).also { report ->
        require(report.multisig == squad && report.at in 1..now)
        require(report.previousAt?.let { it in 1..report.at } != false)
        require(report.runId?.let(runIdPattern::matches) != false)
        report.pending.forEach { require(it.link == BriefingLinkProposal(transactionIndex = it.transactionIndex)) }
        report.breaches.forEach { require(it.link == BriefingLinkPolicy(rule = it.rule)) }
        report.changes.forEach {
            when (it) {
                is BriefingChangeProposal -> require(it.link == BriefingLinkProposal(transactionIndex = it.transactionIndex))
                is BriefingChangePosition -> require((it.link as? BriefingLinkPosition)?.venue == it.venue)
                is BriefingChangePrice -> require(it.link == BriefingLinkAsset(mint = it.asset.mint))
                is BriefingChangeBalance -> require(it.link == BriefingLinkVault(vaultIndex = it.vaultIndex))
            }
        }
        require(report.agent.distinctBy { it.runId }.size == report.agent.size)
        report.agent.forEach { row ->
            require(row.at in 1..report.at && runIdPattern.matches(row.runId))
            require(row.link == BriefingLinkRun(runId = row.runId))
        }
    }
