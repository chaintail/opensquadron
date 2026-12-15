@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.opensquadron.app.feature.intel

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.*

private fun Verdict.tone() = when (this) {
    Verdict.Pass -> TagTone.Pass
    Verdict.Review -> TagTone.Review
    Verdict.Stop -> TagTone.Stop
}

private fun String.clean(limit: Int = 180) = readableLabel(this, limit).let {
    if (length > limit) "$it…" else it
}

internal fun Source.sourceName() = when (this) {
    Source.V_chain -> "Solana"
    Source.V_coingecko -> "CoinGecko"
    Source.V_cmc -> "CoinMarketCap"
    Source.V_pyth -> "Pyth"
    Source.V_jupiter -> "Jupiter"
    Source.V_percolator -> "Percolator"
    Source.V_phoenix -> "Phoenix"
}

internal fun elapsed(at: Long, now: Long): String = when {
    at !in 1..now -> "time unavailable"
    now - at < 60_000L -> "${(now - at) / 1_000L} s ago"
    now - at < 3_600_000L -> "${(now - at) / 60_000L} min ago"
    now - at < 86_400_000L -> "${(now - at) / 3_600_000L} h ago"
    else -> "${(now - at) / 86_400_000L} d ago"
}

@Composable
internal fun Observation(row: ReadingString, now: Long, limit: Long = 120_000L) {
    val age = elapsed(row.observedAt, now)
    val providerAge = row.sourceAt?.takeIf { it != row.observedAt }?.let { " · published ${elapsed(it, now)}" }.orEmpty()
    val slot = row.slot?.let { " · slot $it" }.orEmpty()
    val old = if (row.isOldAt(now, limit)) " · old or unverified" else ""
    Text(row.value.clean(512))
    Note("${row.source.sourceName()} · observed $age$providerAge$slot$old")
}

@Composable
private fun Summary(checks: Checks, assessment: Assessment, now: Long) {
    val verdict = assessment.verdict
    if (verdict != null) {
        ToneTag(verdict.tone(), verdict.name)
    }
    if (checks.pending) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (assessment.total > 0) {
        val at = checks.receivedAt?.let { " · checked ${elapsed(it, now)}" }.orEmpty()
        Note("${assessment.passed} of ${assessment.total} passed$at")
    }
    assessment.detail?.let { Note(it, Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
    if (checks.issue != null && checks.rows.isNotEmpty()) Note("Showing the last available observations.")
    if (checks.rows.any { row -> row.sources.any { it.source == Source.V_coingecko } }) CoinGeckoCredit()
}

private fun Finding.figure(): String? {
    val gap = gap()
    val tolerance = inputs["tolerancePct"]
    return when {
        gap != null && tolerance != null -> {
            val label = when (check) {
                "market.swapMinimum" -> "Below reference"
                "market.minReceived" -> "Shortfall"
                "market.perpLimit" -> "Adverse price gap"
                else -> "Gap"
            }
            "$label ${gap.clean(36)}% · tolerance ${tolerance.clean(36)}%"
        }
        "tradeSharePct" in inputs -> "${inputs.getValue("tradeSharePct").clean(36)}% of pool"
        "widestBps" in inputs -> "Widest gap ${inputs.getValue("widestBps").clean(36)} bps"
        else -> null
    }
}

@Composable
private fun CheckLine(row: Finding, now: Long, limit: Long, full: Boolean) {
    val rating = row.verdictAt(now, limit)
    Text(checkTitle(row.check), style = MaterialTheme.typography.titleMedium)
    ToneTag(rating.tone(), rating.name)
    val past = row.verdict == FindingVerdict.V_pass && rating != Verdict.Pass
    Text((if (past) "Earlier result · " else "") + row.title.clean())
    row.figure()?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
    if (full) {
        row.inputs.forEach { (name, raw) ->
            // Endpoint URLs may contain query credentials. Only show the independently checked result.
            if (!name.contains("endpoint", ignoreCase = true)) {
                Note(name.clean(80).replace(Regex("([a-z])([A-Z])"), "$1 $2").replaceFirstChar { it.uppercase() })
                Text(raw.clean(2048), style = MaterialTheme.typography.bodyMedium)
            }
        }
        row.sources.forEach { Observation(it, now, limit) }
    } else if (row.sources.isNotEmpty()) {
        val oldest = row.sources.minOf { minOf(it.observedAt, it.sourceAt ?: it.observedAt) }
        Note(row.sources.map { it.source.sourceName() }.distinct().joinToString(" · ") + " · ${elapsed(oldest, now)}")
    }
    if (row.sources.isEmpty()) Note("No dated inputs supplied")
}

private fun Checks.ordered(now: Long, limit: Long) = rows.sortedWith(
    compareByDescending<Finding> { it.verdictAt(now, limit) == Verdict.Stop }
        .thenByDescending { it.check.startsWith("market.") }
        .thenByDescending { it.verdictAt(now, limit) },
)

@Composable
internal fun IntelSummary(controller: IntelController, now: Long) {
    val checks = controller.checks
    val assessment = checks.assess(now)
    Panel(Modifier.testTag("intel-summary")) {
        Heading("Checks")
        Summary(checks, assessment, now)
        checks.ordered(now, assessment.ageLimit)
            .filter { it.check.startsWith("market.") || it.verdictAt(now, assessment.ageLimit) != Verdict.Pass }
            .take(3).forEach { row ->
                HorizontalDivider()
                CheckLine(row, now, assessment.ageLimit, false)
            }
        if (checks.rows.isNotEmpty()) {
            OsButton("All ${checks.rows.size} checks", { controller.expanded = true }, wide = true)
        } else if (checks.available && !checks.pending) {
            OsButton("Try again", controller::refresh, wide = true)
        }
        Note("Advisory only. The wallet review checks the transaction separately.")
    }
}

/** Keep the gate visible even when the user scrolls away from the S10 panel. */
@Composable
internal fun ChecksDock(controller: IntelController, view: ProposalView, now: Long) {
    val status = controller.checks.assess(now)
    if (controller.expanded) {
        ModalBottomSheet(
            onDismissRequest = { controller.expanded = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) { ChecksDetail(controller, view, now) }
    }
    if (status.verdict == Verdict.Stop) {
        Column(Modifier.fillMaxWidth().testTag("intel-stop")) {
            TextButton({ controller.expanded = true }, Modifier.fillMaxWidth()) {
                Text(if (status.needsAcknowledgement) "Stop · Read price warning" else "Stop · Review blocking checks")
            }
            if (status.needsAcknowledgement && view.status in setOf(ProposalStatus.V_active, ProposalStatus.V_approved)) {
                Note(controller.checks.rows.firstOrNull { it.verdict == FindingVerdict.V_stop }?.figure()
                    ?: "A price is outside the stated tolerance.")
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(
                        value = controller.acknowledged,
                        enabled = !status.blocked,
                        role = Role.Checkbox,
                        onValueChange = { controller.acknowledge(it, now) },
                    ),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(controller.acknowledged, null, enabled = !status.blocked)
                    Spacer(Modifier.width(8.dp))
                    Text("I read the warning above")
                }
            }
        }
    }
}

@Composable
internal fun ChecksDetail(controller: IntelController, view: ProposalView, now: Long) {
    val checks = controller.checks
    val assessment = checks.assess(now)
    LazyColumn(
        Modifier.fillMaxWidth().testTag("s18"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
    ) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Heading("Checks for #${view.index.value}")
                KeyText(view.multisig.value, full = true)
                Summary(checks, assessment, now)
                Note("The server checks the proposal. Execution needs a fresh device review.")
                OsButton("Run again", controller::refresh, wide = true, enabled = checks.available && !checks.pending)
                checks.changes.forEach { Note(it) }
            }
        }
        items(checks.ordered(now, assessment.ageLimit)) { row ->
            Panel { CheckLine(row, now, assessment.ageLimit, true) }
        }
        item { OsButton("Back to proposal", { controller.expanded = false }, wide = true) }
    }
}
