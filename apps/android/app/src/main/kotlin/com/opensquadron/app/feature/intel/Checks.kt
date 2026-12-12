package com.opensquadron.app.feature.intel

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.proposals.hasPair
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*

private const val MAX_AGE = 120_000L
private val expectedChecks = setOf(
    "recipient.novelty", "program.unknown", "authority.change", "treasury.share", "payment.duplicate",
    "data.stale", "simulation.verdict", "agent.configProposal", "endpoint.mismatch",
)

internal enum class Verdict { Pass, Review, Stop }

internal fun ReadingString.isOldAt(now: Long, limit: Long = MAX_AGE): Boolean {
    val sourceTime = sourceAt ?: observedAt
    return stale || sourceTime !in 1..observedAt || observedAt !in 1..now || now - sourceTime > limit
}

internal fun Finding.verdictAt(now: Long, limit: Long = MAX_AGE): Verdict = when {
    verdict == FindingVerdict.V_stop || code == RiskCode.V_ENDPOINT_MISMATCH ||
        code == RiskCode.V_SIMULATION_CONTRADICTED || code == RiskCode.V_PROVIDER_SPREAD_HIGH -> Verdict.Stop
    verdict == FindingVerdict.V_review || sources.isEmpty() || sources.any { it.isOldAt(now, limit) } ||
        title.isBlank() || code == RiskCode.V_DATA_STALE -> Verdict.Review
    else -> Verdict.Pass
}

/** An unrecognized Stop is never assumed to be an advisory price warning. */
internal fun Finding.gap() = when (check) {
    "market.swapMinimum" -> inputs["underReferencePct"]
    "market.perpLimit" -> inputs["adversePct"]
    "market.minReceived" -> inputs["shortfallPct"]
    else -> null
}

private fun Finding.priceWarning(now: Long, limit: Long): Boolean {
    val pattern = Regex("[0-9]{1,24}(\\.[0-9]{1,24})?")
    val gap = gap()?.takeIf(pattern::matches)?.toBigDecimal() ?: return false
    val tolerance = inputs["tolerancePct"]?.takeIf(pattern::matches)?.toBigDecimal() ?: return false
    return verdict == FindingVerdict.V_stop && code == RiskCode.V_PRICE_TOLERANCE_EXCEEDED &&
        inputs["acknowledgeable"] != "false" && gap > tolerance && sources.isNotEmpty() &&
        sources.none { it.isOldAt(now, limit) }
}

internal data class Assessment(
    val verdict: Verdict?,
    val passed: Int,
    val total: Int,
    val blocked: Boolean,
    val needsAcknowledgement: Boolean,
    val detail: String?,
    val ageLimit: Long,
) {
    fun mayProceed(acknowledged: Boolean) = !blocked && (!needsAcknowledgement || acknowledged)
}

internal data class Checks(
    val rows: List<Finding> = emptyList(),
    val pending: Boolean = false,
    val issue: String? = null,
    val mismatch: Boolean = false,
    val receivedAt: Long? = null,
    val changes: List<String> = emptyList(),
    val available: Boolean = true,
) {
    fun assess(now: Long): Assessment {
        val freshness = rows.firstOrNull { it.check == "data.stale" }
        val limit = freshness?.inputs?.get("maxAgeMs")?.toLongOrNull()?.coerceIn(0L, MAX_AGE) ?: MAX_AGE
        val stops = rows.filter { it.verdictAt(now, limit) == Verdict.Stop }
        val hard = mismatch || stops.any { !it.priceWarning(now, limit) }
        val full = rows.map { it.check }.containsAll(expectedChecks) && rows.any {
            it.check == "endpoint.mismatch" && it.inputs["match"] == "true" &&
                it.inputs["complete"] == "true" && it.inputs["independentHosts"] == "true" &&
                !it.inputs["accounts"].isNullOrEmpty()
        }
        val outdated = receivedAt?.let { it !in 1..now || now - it > limit } == true ||
            rows.any { it.sources.isEmpty() || it.sources.any { source -> source.isOldAt(now, limit) } }
        val passed = rows.count { it.verdictAt(now, limit) == Verdict.Pass }
        val rating = when {
            hard || stops.isNotEmpty() -> Verdict.Stop
            rows.isEmpty() -> null
            issue != null || pending || !full || outdated || passed != rows.size -> Verdict.Review
            else -> Verdict.Pass
        }
        val note = when {
            mismatch -> "The proposal evidence doesn’t match. Refresh both RPC reads before continuing."
            hard -> "This warning cannot be overridden. Review the evidence before taking another action."
            pending -> "Checking the proposal…"
            issue != null -> issue
            outdated -> "Some observations are old or missing. Check the inputs again."
            rows.isNotEmpty() && !full -> "Only part of the proposal was checked."
            else -> null
        }
        return Assessment(rating, passed, rows.size, hard || pending, stops.isNotEmpty() && !hard, note, limit)
    }

    fun update(proposal: ProposalView, result: RepositoryResult<List<Finding>>, now: Long): Checks {
        fun problem(message: String, conflict: Boolean = false) =
            copy(issue = message, pending = false, mismatch = conflict || mismatch, changes = emptyList())
        val next = when (result) {
            is RepositoryResult.Success -> result.value
            is RepositoryResult.EndpointMismatch -> return problem("Endpoint disagreement.", true)
            is RepositoryResult.NotFound -> return problem("This proposal isn’t available for checks.")
            is RepositoryResult.Unavailable -> return problem("Checks aren’t available for this proposal.")
            is RepositoryResult.Failure -> return problem("Couldn’t refresh the checks. Try again.", result.code == "ENDPOINT_MISMATCH")
        }
        if (next.isEmpty() || next.size > 256) return problem("No usable checks came back.")
        if (!proposal.hasPair() || next.conflictsWith(proposal)) {
            return problem("Checks don’t match the current proposal.", true)
        }
        val changes = if (rows.isEmpty()) emptyList() else changesBetween(rows, next)
        return Checks(rows = next, receivedAt = now, changes = changes)
    }

    companion object {
        val Off = Checks(issue = "This build has no server for proposal checks. Review the decoded instructions and simulation.", available = false)
    }
}

private fun List<Finding>.conflictsWith(proposal: ProposalView): Boolean {
    val expected = "proposal ${proposal.index.value} is ${proposal.status.name.removePrefix("V_")}"
    if (any { row -> row.sources.any {
            it.source == Source.V_chain && it.value.startsWith("proposal ") && " is " in it.value && it.value != expected
        } }) return true
    val pair = filter { it.check == "endpoint.mismatch" }
    if (pair.isEmpty()) return false
    val inputs = pair.singleOrNull()?.inputs ?: return true
    if (inputs["match"] == "false" || inputs["independentHosts"] == "false" || inputs["complete"] == "false") return true
    val accounts = inputs["accounts"] ?: return false
    // The public server redacts endpoint paths. Compare account bytes by PDA, never by provider URL.
    return runCatching {
        val hashes = Json.parseToJsonElement(accounts).jsonArray.map { row ->
            row.jsonObject.getValue("address").jsonPrimitive.content to row.jsonObject.getValue("dataHash").jsonPrimitive.content
        }
        listOf(proposal.pdas.transaction, proposal.pdas.proposal).any { address ->
            val device = proposal.read.accounts.singleOrNull { it.address == address }
            val reported = hashes.singleOrNull { it.first == address.value }
            device == null || reported == null || device.dataHash != reported.second
        }
    }.getOrDefault(true)
}

private fun changesBetween(old: List<Finding>, fresh: List<Finding>): List<String> {
    fun Finding.key() = listOf(check, inputs["action"], inputs["mint"], inputs["market"])
    val prior = old.groupBy { it.key() }
    val current = fresh.groupBy { it.key() }
    return (prior.keys + current.keys).mapNotNull { key ->
        val before = prior[key]
        val after = current[key]
        val name = checkTitle(key.first().orEmpty())
        when {
            before == null -> "$name added"
            after == null -> "$name no longer reported"
            before.map { it.verdict } != after.map { it.verdict } -> "$name verdict changed"
            before.flatMap { it.sources }.map { it.value } != after.flatMap { it.sources }.map { it.value } ->
                "$name inputs changed"
            else -> null
        }
    }
}

internal fun checkTitle(id: String) = when (id) {
    "market.swapMinimum", "market.minReceived" -> "Minimum received"
    "market.perpLimit" -> "Limit price"
    "market.poolDepth" -> "Pool depth"
    "market.providerSpread" -> "Price sources"
    "recipient.novelty" -> "New recipients"
    "program.unknown" -> "Programs"
    "authority.change" -> "Account control"
    "treasury.share" -> "Treasury share"
    "payment.duplicate" -> "Duplicate payments"
    "data.stale" -> "Data freshness"
    "simulation.verdict" -> "Simulation"
    "agent.configProposal" -> "Agent permissions"
    "endpoint.mismatch" -> "RPC agreement"
    else -> id.filterNot { it.isISOControl() || it.category == CharCategory.FORMAT }.take(80)
}
