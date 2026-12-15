package com.opensquadron.app.feature.home

import com.opensquadron.app.ui.kit.CoinGeckoCredit
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.assets.AssetsFeature
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.sign.paymentReview
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.readableLabel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.AllocationBar
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import com.opensquadron.app.ui.kit.Segment
import com.opensquadron.app.ui.kit.SignStyle
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.FindingVerdict
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.SquadronOverview

internal fun allocation(items: List<Holding>, model: SquadronOverview, now: Long): List<Segment> {
    val values = items.filter { it.raw != "0" }.groupBy { it.mint }.map { (mint, rows) ->
        val amount = Fmt.sumExact(rows.map { it.usd(model, now) ?: return emptyList() })
        Segment(mint, rows.first().name, amount)
    }.filter { Fmt.compareExact(it.value, "0") > 0 }.sortedWith { a, b -> Fmt.compareExact(b.value, a.value) }
    val total = Fmt.sumExact(values.map { it.value })
    val visible = if (values.size <= 4) values else values.take(3) +
        Segment("other", "Other", Fmt.sumExact(values.drop(3).map { it.value }))
    return visible.map { it.copy(share = Fmt.percent(Fmt.shareOf(it.value, total), 1, Rounding.HalfEven)) }
}

@Composable
internal fun Home(
    identity: SquadronIdentity,
    member: Address?,
    reads: TreasuryReads,
    verified: BalanceRead.Verified?,
    selected: Int?,
    now: Long,
    server: String?,
    loading: Boolean,
    nav: ShellNavigator,
    features: List<Feature>,
    choose: @Composable () -> Unit,
) {
    val items = verified?.items.orEmpty()
    val overview = reads.projection
    val model = overview?.takeIf {
        selected == null && verified != null && verified.incompleteVaults.isEmpty() && it.reconciles(items, now)
    }
    Panel {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Note(if (model == null) "SOL balance" else "Net asset value", Modifier.weight(1f))
            choose()
        }
        val value = when {
            model != null -> Fmt.usd(model.navUsd.value, Rounding.HalfEven)
            verified != null -> Fmt.sumExact(items.filter { it.mint == "SOL" }.map { it.exact }) + " SOL"
            else -> "—"
        }
        BasicText(
            text = value,
            modifier = Modifier.fillMaxWidth().testTag("s05-nav"),
            style = MaterialTheme.typography.displayMedium.copy(
                color = MaterialTheme.colorScheme.onSurface, fontFeatureSettings = "tnum",
            ),
            autoSize = TextAutoSize.StepBased(
                minFontSize = MaterialTheme.typography.titleSmall.fontSize,
                maxFontSize = MaterialTheme.typography.displayMedium.fontSize,
            ),
            maxLines = 1,
        )
        if (model != null) {
            val changes = listOfNotNull(
                model.dayChangePct?.let { Fmt.percent(it.value, 1, Rounding.HalfEven, SignStyle.Always) },
                model.dayChangeUsd?.let { Fmt.usd(it.value, Rounding.HalfEven, SignStyle.Always) },
            )
            if (changes.isNotEmpty()) Text("${changes.joinToString(" · ")} today", Modifier.testTag("s05-day-change"))
            val segments = allocation(items, model, now)
            if (segments.isNotEmpty()) {
                AllocationBar(segments, "In vaults by asset", Modifier.testTag("s05-alloc"))
            }
            Note("Estimate from $server · ${Fmt.clock(model.observedAt, now)}")
            if (model.balances.any { it.price?.source == opensquadron.chaincore.model.Source.V_coingecko }) {
                CoinGeckoCredit()
            }
        } else if (!loading && verified != null) {
            Note(when {
                selected != null -> "SOL only · View all tokens in Assets"
                server == null -> "SOL only · Prices unavailable"
                reads.overview == null -> "Checking portfolio prices…"
                overview == null -> "Portfolio estimate unavailable"
                overview.isOld(now) -> "Prices from $server are out of date."
                else -> "Portfolio estimate doesn’t match the verified balances."
            })
        }
        val role = when {
            member == null -> "Watching"
            member in identity.voters -> "Voter"
            member in identity.members -> "Member"
            else -> "Watching"
        }
        Note(listOfNotNull(role, member?.let { Fmt.shortKey(it.value) }, identity.thresholdText).joinToString(" · "),
            Modifier.testTag("s05-metric-threshold"))
    }

    Queue(reads, identity, member, selected, nav, features)

    val spot = reads.solPrice
    if (verified != null && verified.incompleteVaults.isEmpty() && spot != null &&
        spot.source == opensquadron.chaincore.model.Source.V_coingecko && !spot.isOld(now)
    ) {
        val sol = items.filter { it.mint == "SOL" }
        if (sol.isNotEmpty() && sol.all { it.canonicalUnit && it.decimals == 9 }) {
            SolExposure(Fmt.sumExact(sol.map { it.exact }), spot, now)
        }
    }
    NavRow("View assets", "Balances and receive addresses", "s05-assets") { nav.open(AssetsFeature.route) }
    if (server != null) {
        when (val state = reads.health) {
            null -> Note("Checking treasury health…")
            is RepositoryResult.Success -> {
                val findings = state.value.filter { it.verdict != FindingVerdict.V_pass }
                    .sortedByDescending { it.verdict == FindingVerdict.V_stop }
                if (findings.isNotEmpty()) {
                    Heading("Treasury checks")
                    findings.forEach { finding ->
                        val label = readableLabel(finding.title, 120)
                        if (finding.verdict == FindingVerdict.V_stop) Message("Stop · $label")
                        else Note("Review · $label")
                    }
                    reads.healthAt?.let { Note("$server · Fetched ${Fmt.clock(it, now)}") }
                }
            }
            else -> Note("Treasury checks unavailable")
        }
    }
    if (model != null) {
        Panel {
            Metric("Liquid reserves", Fmt.usd(model.liquidReservesUsd.value, Rounding.HalfEven), "s05-metric-reserves")
            model.runwayMonths?.let { Metric("Runway", "${it.value} months", "s05-metric-runway") }
            model.exposure.singleOrNull { it.asset == "SOL" }?.let {
                Metric("Net SOL exposure", Fmt.usd(it.netUsd.value, Rounding.HalfEven), "s05-metric-net-sol")
            }
            Note("$server · ${Fmt.clock(model.observedAt, now)}")
        }
    }
}

@Composable
private fun Metric(label: String, value: String, tag: String) {
    Row(Modifier.fillMaxWidth().testTag(tag), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Note(label, Modifier.weight(1f))
        Text(value, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
    }
}

@Composable
private fun Queue(
    reads: TreasuryReads,
    identity: SquadronIdentity,
    member: Address?,
    selected: Int?,
    nav: ShellNavigator,
    features: List<Feature>,
) {
    val rows = actionable(reads, identity, member, selected)
    val needs = rows.takeWhile { it.second in setOf(Attention.Vote, Attention.Cancel, Attention.Execute) }
    val list = features.singleOrNull { it.route == "proposals" }
    var expanded by remember(selected) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().testTag("s05-needs"), verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
        Heading(if (needs.isEmpty()) "Pending proposals" else "Needs you")
        when {
            reads.proposals == null -> Note("Checking proposals…")
            reads.queue == null -> Message("Couldn’t verify the proposal list. Refresh to try again.")
            rows.isEmpty() && reads.queueComplete -> Note(
                if (selected == null) "No pending proposals found." else "No pending proposals for this vault.",
                Modifier.testTag("s05-empty"),
            )
            else -> {
                val visible = if (expanded) rows else rows.take(3)
                visible.forEachIndexed { index, (proposal, priority) ->
                    if (index > 0 && index == needs.size) Heading("Other proposals")
                    val route = AppLinks.resolveRoute(AppLink.Proposal(identity.address, proposal.index), features)
                    ProposalSummary(proposal, priority, route, nav)
                }
                if (list == null && rows.size > 3) {
                    OsButton(if (expanded) "Show fewer" else "Show ${rows.size} loaded proposals", { expanded = !expanded }, wide = true)
                }
            }
        }
        if (reads.queue != null && !reads.queueComplete) {
            Note("Partial results. Other proposals may need your vote. Check earlier proposals or refresh.",
                Modifier.testTag("s05-partial"))
        }
        if (list != null) {
            NavRow("All proposals", null, "s05-all-proposals") { nav.open(list.route) }
        }
    }
}

@Composable
private fun ProposalSummary(proposal: ProposalView, priority: Attention, route: String?, nav: ShellNavigator) {
    val index = proposal.index.value
    var details by remember(index) { mutableStateOf(false) }
    val status = proposal.status.name.removePrefix("V_").replaceFirstChar { it.uppercase() }
    val payments = remember(proposal) { paymentReview(proposal.actions) }
    val liveApproval = proposal.status == ProposalStatus.V_approved && (!proposal.stale || proposal.kind != ProposalViewKind.V_config)
    val label = when (priority) {
        Attention.Vote -> "Review vote"
        Attention.Cancel -> "Review cancellation"
        Attention.Execute -> "Review execution"
        Attention.Waiting -> "Check time lock"
        Attention.Voted -> "Vote recorded"
        Attention.Watch -> if (proposal.stale && !liveApproval) "Stale" else status
    }
    val tone = when {
        (proposal.stale && !liveApproval && priority != Attention.Cancel) ||
            proposal.flags.any { it.severity == Severity.V_danger } -> TagTone.Stop
        priority in setOf(Attention.Vote, Attention.Cancel, Attention.Execute) -> TagTone.You
        else -> TagTone.Muted
    }
    val target = proposal.vaultIndex?.let { "Vault $it" } ?: "Squadron"
    Panel(Modifier.testTag("s05-needs-row-$index").clickable(
        role = Role.Button, onClickLabel = if (route != null) "Open proposal" else if (details) "Hide details" else "Show details",
    ) {
        if (route != null) nav.open(route) else details = !details
    }) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            Text("#$index", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            ToneTag(tone, label)
        }
        payments?.heading?.let { heading ->
            Text(heading, style = MaterialTheme.typography.titleMedium)
            SignRules.amountOf(proposal.actions)?.let { Note("$it total") }
            if (payments.needsCare) Note(payments.notes.first())
        }
        Note("$target · ${proposal.approved.size} of ${proposal.threshold} approvals")
        if (proposal.kind == ProposalViewKind.V_batch) Note("Batch · Read only on Android")
        if (proposal.status == ProposalStatus.V_approved && !liveApproval) {
            Note("These settings can no longer run. Voters can still cancel.")
        }
        if (liveApproval && proposal.stale) Note("Approved under earlier settings. This can still execute under the current time lock.")
        if (liveApproval && proposal.cancelled.isNotEmpty()) Note("A vote to cancel does not pause execution.")
        if (proposal.flags.isNotEmpty()) {
            Text("Review ${proposal.flags.size} risk " + if (proposal.flags.size == 1) "flag" else "flags")
        }
        if (details) {
            Note("$status · ${proposal.rejected.size} rejected · ${proposal.cancelled.size} votes to cancel")
            payments?.lines?.forEachIndexed { i, line ->
                Note("${i + 1}. ${line.amount.value} ${line.asset.symbol} to account")
                com.opensquadron.app.ui.kit.KeyText(line.to.value, full = true)
            }
            Note("Created by ${Fmt.shortKey(proposal.creator.value)}")
            proposal.memo?.let { Note("Memo · ${readableLabel(it, 120)}") }
            proposal.flags.forEach { flag -> Note(flag.code.name.removePrefix("V_").replace('_', ' ')) }
        }
    }
}
