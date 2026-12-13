package com.opensquadron.app.feature.agents

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import com.opensquadron.app.feature.intel.Observation
import com.opensquadron.app.feature.intel.elapsed
import com.opensquadron.app.feature.intel.sourceName
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.*

internal fun LazyListScope.runDetail(desk: AgentDesk, now: Long) {
    val run = desk.selected ?: return
    val evidence = desk.linked
    item {
        Panel {
            Heading(if (evidence == null) "Run details" else "Why proposal #${evidence.target.index.value}?")
            ToneTag(TagTone.Machine, run.status.replace('-', ' '))
            Text(run.id)
            Note("${run.trigger.display()} · ${elapsed(run.at, now)}")
            run.chosen?.let {
                Heading("Choice · ${it.id}")
                Note("Selected by ${it.by} ${it.model?.display().orEmpty()}")
                Text(it.reason.display(1000))
            } ?: Note("No option selected")
            if (run.status == "error" || run.status == "refused-by-guard") {
                Note("The run stopped without a confirmed proposal.")
                run.error?.let { Text(it.display(512)) }
            }
            if (evidence != null) {
                HorizontalDivider()
                ToneTag(TagTone.Pass, "Creation verified")
                Note("The signed creation and chosen instructions match both RPCs at slot ${evidence.slot}.")
                KeyText(evidence.signature.value, full = true)
                if (desk.focus == null) {
                    OsButton("Open proposal #${evidence.target.index.value}", desk::openProposal,
                        enabled = !desk.busy, wide = true)
                } else {
                    OsButton("Back to proposal", { desk.showing = false; desk.close() }, wide = true)
                }
            } else if (run.proposal != null) {
                Note("The server reports proposal #${run.proposal.index.value}. Its creation is unverified.")
            }
        }
    }
    item {
        Panel {
            Heading("Evidence")
            Note("Policy hash · recorded at run time")
            KeyText(run.policyHash, full = true)
            desk.policy?.let { if (it.hash != run.policyHash) Note("This differs from the policy you last read.") }
            Note("Input hash · checked on this device")
            KeyText(run.inputsHash, full = true)
            Note("These are historical readings. Check current values before acting.")
            if (run.inputs.any { it.reading.source == Source.V_coingecko }) Note("Powered by CoinGecko API")
        }
    }
    item { Heading("Rules · ${run.evaluations.size}") }
    items(run.evaluations.sortedBy { it.state != "breach" }) { rule ->
        Panel {
            ToneTag(if (rule.state == "breach") TagTone.Review else TagTone.Muted,
                if (rule.state == "breach") "Breach" else "Within rule")
            Text(rule.rule.display())
            Text("${rule.current.value} observed · ${rule.limit.value} limit")
            Note(if (rule.onChain) "On-chain rule reported by the agent" else "Advisory policy")
        }
    }
    item { Heading("Options · ${run.options.size}") }
    items(run.options) { option ->
        Panel {
            if (option.id == run.chosen?.id) ToneTag(TagTone.Machine, "Selected")
            Text(option.id)
            Text(option.summary.display())
            Note("Vault ${option.plan.vaultIndex} · ${option.plan.instructions.size} instructions")
            option.effect.forEach { (name, value) -> Text("${name.display()} · ${value.value}") }
        }
    }
    item { Heading("Inputs · ${run.inputs.size}") }
    items(run.inputs) { row ->
        Panel {
            Note(row.name.display())
            Observation(row.reading, now)
        }
    }
}

private fun AssetRef.identity() = when {
    mint.value == "SOL" -> "SOL"
    symbol.isNullOrBlank() -> mint.value
    else -> "${symbol.orEmpty().display(24)} · ${mint.value}"
}

internal fun LazyListScope.briefing(desk: AgentDesk, now: Long) {
    val report = desk.briefing
    if (report == null) {
        item {
            Heading("Latest briefing")
            Note("There’s no stored briefing for this squadron yet.")
        }
        return
    }
    item {
        Panel {
            Heading("Latest briefing")
            KeyText(report.multisig.value, full = true)
            Note("Stored ${elapsed(report.at, now)} · ${Fmt.clock(report.at, now)}")
            Note("Historical snapshot. Current prices and proposal status may differ.")
            report.summary?.let {
                ToneTag(TagTone.Machine, if (it.writer == BriefingSummaryWriter.V_model) "Model summary" else "Rule summary")
                Text(it.text.display(1200))
            }
            HorizontalDivider()
            Heading("${report.nav.navUsd.value} USD")
            Note("Net asset value")
            report.nav.changeUsd?.let { Text("Change · ${it.value} USD") }
            report.nav.runwayMonths?.let { Text("Runway · ${it.value} months") }
            report.previousAt?.let { Note("Previous briefing · ${Fmt.clock(it, now)}") }
            val sources = report.nav.priceSources.distinct()
            Note(sources.joinToString(" · ") { it.sourceName() }.ifBlank { "No price sources supplied" })
            if (Source.V_coingecko in sources) Note("Powered by CoinGecko API")
        }
    }
    item { Heading("Changes · ${report.changes.size}") }
    items(report.changes) { row ->
        Panel {
            when (row) {
                is BriefingChangePrice -> {
                    Note("Price · ${row.asset.identity()}")
                    Text("${row.changePct.value}%")
                }
                is BriefingChangeBalance -> {
                    Note("Vault ${row.vaultIndex} · ${row.asset.identity()}")
                    Text(row.amount.value)
                }
                is BriefingChangePosition -> {
                    Note("${row.venue.name.removePrefix("V_")} · ${row.side.name.removePrefix("V_")}")
                    Text("${row.symbol.display()} · ${row.event.name.removePrefix("V_")}")
                }
                is BriefingChangeProposal -> {
                    Note(row.status.name.removePrefix("V_"))
                    OsButton("Check proposal #${row.transactionIndex.value}", { desk.pendingProposal(row.transactionIndex) },
                        wide = true, enabled = !desk.busy)
                }
            }
        }
    }
    item { Heading("Breaches · ${report.breaches.size}") }
    items(report.breaches) { breach ->
        Panel {
            Text(breach.rule.display())
            Text("${breach.current.value} observed · ${breach.limit.value} limit")
            Note(if (breach.onChain) "Reported on-chain rule" else "Advisory policy")
        }
    }
    item { Heading("Waiting on members · ${report.pending.size}") }
    items(report.pending) { pending ->
        Panel {
            Text(if (pending.status == BriefingPendingStatus.V_active) "Awaiting votes" else "Awaiting execution")
            OsButton("Check proposal #${pending.transactionIndex.value}", { desk.pendingProposal(pending.transactionIndex) },
                wide = true, enabled = !desk.busy)
        }
    }
    item { Heading("Agent activity · ${report.agent.size}") }
    items(report.agent) { row ->
        Panel {
            Text(row.status.name.removePrefix("V_").replace('_', ' '))
            Note(elapsed(row.at, now))
            row.verdict?.let { Note("Recorded verdict · ${it.name.removePrefix("V_")}") }
            if (row.status != BriefingAgentRowStatus.V_checked) {
                OsButton("Run ${row.runId}", { desk.openRun(row.runId) }, wide = true, enabled = !desk.busy)
            } else Note("Proposal check · ${row.runId}")
        }
    }
}
