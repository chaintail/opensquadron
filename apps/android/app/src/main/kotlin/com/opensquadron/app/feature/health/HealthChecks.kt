package com.opensquadron.app.feature.health

import com.opensquadron.app.feature.members.GovernanceSnapshot
import com.opensquadron.app.feature.members.NATIVE
import com.opensquadron.app.feature.members.PROPOSAL_WINDOW
import com.opensquadron.app.feature.members.canExecute
import com.opensquadron.app.feature.members.canVote
import com.opensquadron.app.feature.members.controlled
import com.opensquadron.app.feature.members.durationLabel
import com.opensquadron.app.feature.members.executors
import com.opensquadron.app.feature.members.voters
import com.opensquadron.app.ui.kit.TagTone

internal data class HealthCheck(
    val title: String,
    val tone: TagTone,
    val summary: String,
    val address: String? = null,
    val proposals: List<String> = emptyList(),
)

internal data class ScanCoverage(
    val roster: String,
    val proposals: String,
    val instructions: String,
    val missing: Int,
)

internal fun scanCoverage(snapshot: GovernanceSnapshot): ScanCoverage {
    val last = snapshot.roster.transactionIndex.toBigInteger()
    val checked = last.min(PROPOSAL_WINDOW.toBigInteger()).toInt()
    val first = last - checked.toBigInteger() + java.math.BigInteger.ONE
    val records = snapshot.recent
    val absent = checked - records.orEmpty().size
    val range = if (first == last) "#$last" else "#$first–#$last"
    val proposals = when {
        records == null -> "Proposal history unavailable."
        checked == 0 -> "No proposal numbers assigned yet."
        else -> "Checked $range · ${records.size} " + (if (records.size == 1) "record found." else "records found.") +
            (if (snapshot.partialHistory) " Older proposals weren’t checked." else "")
    }
    val known = records.orEmpty().count { !it.isConfig && it.nonce != null }
    val unknown = records.orEmpty().count { !it.isConfig && it.nonce == null }
    val messages = when {
        records == null -> "Couldn’t check vault instructions."
        known == 0 -> "No vault messages could be checked."
        known == 1 -> "Checked one vault message for nonce instructions."
        else -> "Checked $known vault messages for nonce instructions."
    } + (if (unknown > 0) " $unknown unresolved." else "")
    val inventory = when (val n = snapshot.limits?.entries?.size) {
        null -> "Limit list unavailable."
        0 -> "No limits found."
        1 -> "1 limit verified."
        else -> "$n limits verified."
    }
    return ScanCoverage("Both providers verified the roster and rules. $inventory", proposals, messages, absent)
}

internal fun healthChecks(snapshot: GovernanceSnapshot): List<HealthCheck> = buildList {
    val roster = snapshot.roster
    val delay = roster.timeLock
    add(if (delay == 0L) HealthCheck("Time lock", TagTone.Review, "An approved proposal can execute immediately.")
        else HealthCheck("Time lock", TagTone.Pass, "Members wait ${durationLabel(delay)} after approval to execute."))

    val n = roster.voters
    val votes = "${roster.threshold} of $n voters. "
    val solo = roster.members.firstOrNull { it.canVote && it.canExecute }
    val threshold = "Voting and execution"
    add(when {
        roster.threshold !in 1..n -> HealthCheck(threshold, TagTone.Stop, votes + "The threshold is unreachable.")
        roster.executors == 0 -> HealthCheck(threshold, TagTone.Stop, votes + "Nobody can execute approved proposals.")
        roster.threshold == 1 && solo != null -> HealthCheck(threshold, TagTone.Stop,
            votes + "This key can approve and execute alone.", solo.key)
        roster.threshold == 1 -> HealthCheck(threshold, TagTone.Review, votes + "One key can approve alone.")
        roster.threshold * 2 <= n -> HealthCheck(threshold, TagTone.Review,
            votes + "A majority of voters isn’t needed.")
        roster.executors == 1 -> HealthCheck(threshold, TagTone.Review,
            votes + "Only one key can execute.", roster.members.single { it.canExecute }.key)
        else -> HealthCheck(threshold, TagTone.Pass, votes + "${roster.executors} members can execute.")
    })

    add(if (roster.controlled) HealthCheck("Configuration authority", TagTone.Stop,
        "This key can change membership and approval rules without a vote.", roster.configAuthority)
        else HealthCheck("Configuration authority", TagTone.Pass, "Only a member vote can change the rules."))

    val keys = roster.members.map { it.key }.toSet()
    val limits = snapshot.limits?.entries?.map { it.data }
    val outsider = limits?.flatMap { it.members }?.firstOrNull { it !in keys }
    val spending = "Direct spending"
    add(when {
        limits == null -> HealthCheck(spending, TagTone.Muted, "The providers couldn’t verify all spending limits.")
        limits.isEmpty() -> HealthCheck(spending, TagTone.Pass, "No spending limits bypass a vote.")
        outsider != null -> HealthCheck(spending, TagTone.Stop, "A limit grants direct spending to a nonmember.", outsider)
        limits.any { it.destinations.isEmpty() && it.mint == NATIVE && it.amount.toBigInteger() >= 10_000_000_000L.toBigInteger() } ->
            HealthCheck(spending, TagTone.Stop, "A limit of 10 SOL or more allows payments to anyone.")
        limits.any { it.destinations.isEmpty() } -> HealthCheck(spending, TagTone.Review,
            "A limit allows payments to anyone without a vote or time lock.")
        else -> HealthCheck(spending, TagTone.Review, "Spending limits bypass the vote and time lock.")
    })

    val coverage = scanCoverage(snapshot)
    val history = snapshot.recent
    val pending = history?.filter { it.awaitingExecution }
    val approvals = "Approved and unexecuted"
    add(when {
        pending == null -> HealthCheck(approvals, TagTone.Muted, "Recent approvals couldn’t be verified.")
        pending.isNotEmpty() -> HealthCheck(approvals,
            if (pending.any { it.stale }) TagTone.Stop else TagTone.Review,
            "Review ${pending.size} pending. Approved vault proposals can still execute after membership changes.",
            proposals = pending.map { it.index })
        snapshot.partialHistory || coverage.missing > 0 -> HealthCheck(approvals, TagTone.Muted,
            "None in available records. ${coverage.proposals}")
        else -> HealthCheck(approvals, TagTone.Pass, "No outstanding approvals found.")
    })

    val hits = history?.filter { it.nonce == true }.orEmpty()
    val nonce = "Durable nonces"
    val scope = "${coverage.instructions} Member nonce accounts and signature history weren’t scanned."
    add(if (hits.isNotEmpty()) HealthCheck(nonce, TagTone.Review,
        "These proposals use nonce instructions. A nonce can allow signing in advance. $scope",
        proposals = hits.map { it.index })
    else HealthCheck(nonce, TagTone.Muted, scope))

    val collector = roster.rentCollector
    add(when (collector) {
        null -> HealthCheck("Account rent", TagTone.Review, "No rent collector. Account rent can’t be reclaimed.")
        snapshot.vaultZero -> HealthCheck("Account rent", TagTone.Pass, "Rent goes to Vault 0 when accounts close.")
        else -> HealthCheck("Account rent", TagTone.Review, "Confirm where reclaimed rent goes.", collector)
    })
}
