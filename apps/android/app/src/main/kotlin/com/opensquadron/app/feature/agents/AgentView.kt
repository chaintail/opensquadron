package com.opensquadron.app.feature.agents

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import com.opensquadron.app.feature.intel.elapsed
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.ui.kit.*

internal fun String.display(limit: Int = 280) = readableLabel(this, limit).ifBlank { "Unavailable" }

@Composable
internal fun AgentView(desk: AgentDesk, now: Long, connect: () -> Unit, dismiss: (() -> Unit)? = null) {
    val tag = when (desk.page) {
        AgentPage.Policy -> "s23"
        AgentPage.Run -> "s24"
        AgentPage.Briefing -> "s25"
        AgentPage.History -> "agent-history"
        AgentPage.Consent -> "member-review"
        AgentPage.Pause -> "agent-pause"
        AgentPage.Overview -> "agent-overview"
    }
    Column(Modifier.fillMaxSize().testTag(tag)) {
        desk.progress?.let {
            LinearProgressIndicator(Modifier.fillMaxWidth())
            Note(it, Modifier.padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite })
        }
        desk.message?.let { Message(it, !it.startsWith("Agent paused"), Modifier.padding(12.dp)) }
        key(desk.page) {
            LazyColumn(
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(14.dp),
                contentPadding = PaddingValues(16.dp),
            ) {
                if (desk.page != AgentPage.Overview || dismiss != null) item {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        if (desk.page != AgentPage.Overview) TextButton(desk::back, enabled = !desk.busy) { Text("Back") }
                        if (dismiss != null) TextButton(dismiss) { Text("Close") }
                    }
                }
                when (desk.page) {
                    AgentPage.Overview -> item { Overview(desk, now, connect) }
                    AgentPage.Consent -> item { SignInReview(desk, now) }
                    AgentPage.Pause -> item { ConfirmPause(desk) }
                    AgentPage.Policy -> item { PolicyCard(desk) }
                    AgentPage.History -> history(desk, now)
                    AgentPage.Run -> runDetail(desk, now)
                    AgentPage.Briefing -> briefing(desk, now)
                }
                if (desk.authenticated) item {
                    OsButton("End private review", desk::close, wide = true, enabled = !desk.busy)
                }
            }
        }
    }
}

@Composable
private fun Overview(desk: AgentDesk, now: Long, connect: () -> Unit) {
    val agent = desk.agent
    val roster = desk.roster
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Heading(desk.focus?.let { "Agent history for #${it.index.value}" } ?: "Squadron agent")
        KeyText(desk.scope.squad.value, full = true)
        if (!desk.trusted) {
            Note("Agent records need the OpenSquadron member service. This build isn’t connected to it.")
            return@Column
        }
        if (agent != null) {
            Panel {
                Heading(agent.label.display(64))
                ToneTag(if (agent.state == "active") TagTone.Machine else TagTone.Muted, when (agent.state) {
                    "active" -> "Active"
                    "paused" -> "Paused"
                    else -> "Not a member"
                })
                KeyText(agent.key.value, full = true)
                val permissions = roster?.permissions?.get(agent.key)
                when {
                    roster == null -> Note("On-chain permissions unavailable")
                    permissions == null -> Note("This key isn’t on the current member list.")
                    permissions != 1 -> Message("This key has unexpected permissions. Private actions are blocked.")
                    else -> Note("Propose only · no vote or execution permission")
                }
                roster?.let { Note("Paired RPCs · slot ${it.slot} · ${elapsed(desk.checkedAt, now)}") }
                HorizontalDivider()
                Note("Duties")
                Text(agent.duties.joinToString(" · ").ifEmpty { "None" })
                Note(if (agent.mode == "rule") "Chooses by rule order" else
                    "Model · ${agent.provider} ${agent.model?.display().orEmpty()}")
                Text("${agent.proposals} proposals created")
                val balance = agent.rent.value.toBigDecimal().movePointLeft(9).stripTrailingZeros().toPlainString()
                Text("$balance SOL for rent and fees")
                agent.lastRunAt?.let { Note("Last run ${elapsed(it, now)}") }
            }
            if (desk.scope.member == null) {
                Note("Connect a squadron member to review private history.")
                OsButton("Connect wallet", connect, wide = true)
            } else if (!desk.canRead) {
                Note("History requires a current member wallet and a verified propose-only agent.")
            } else if (!desk.authenticated) {
                Note("Runs and briefings are private. Check the exact sign-in request before opening the wallet.")
                OsButton("Review member sign-in", desk::review, tone = ButtonTone.Primary, wide = true, enabled = !desk.busy)
            } else {
                OsButton("Run history", { desk.runs() }, wide = true, enabled = !desk.busy)
                if (desk.focus == null) {
                    OsButton("Latest briefing", desk::showBriefing, wide = true, enabled = !desk.busy)
                    if (agent.state == "active") OsButton("Review pause", desk::reviewPause, wide = true, enabled = !desk.busy)
                }
            }
        } else if (desk.checkedAt > 0) {
            Heading("No agent here")
            Note("There’s no agent record for this squadron. You can still check its policy.")
        }
        OsButton("Read policy", desk::showPolicy, wide = true, enabled = !desk.busy)
        if (!desk.authenticated) OsButton("Refresh", desk::refresh, wide = true, enabled = !desk.busy)
    }
}

@Composable
private fun SignInReview(desk: AgentDesk, now: Long) {
    val proof = desk.consent ?: return
    Panel {
        Heading("Sign in as a member")
        Note("This app can read private runs and briefings. Pausing requires a separate hold. Signing this message cannot approve a proposal or transfer funds.")
        Note("Agent")
        KeyText(desk.agent?.key?.value.orEmpty(), full = true)
        Note("Wallet message · Solana mainnet")
        Text(proof.message, style = MaterialTheme.typography.bodyMedium)
        Note("The session lasts up to ten minutes. Leaving this screen ends private access.")
        key(proof) {
            HoldToConfirm(HoldVerb.SignIn, "to review agent activity", { desk.confirm(proof) },
                enabled = !desk.busy && proof.fresh(now))
        }
    }
}

@Composable
private fun ConfirmPause(desk: AgentDesk) {
    val review = desk.pauseReview ?: return
    Panel {
        Heading("Pause this agent?")
        Text("Stop future agent runs for this squadron. Existing proposals can still be voted on and executed.")
        Note("Agent")
        KeyText(review.key.value, full = true)
        Note("Squadron · Solana mainnet")
        KeyText(desk.scope.squad.value, full = true)
        Note("Member")
        KeyText(desk.scope.identity().member.value, full = true)
        Note("Pausing keeps the agent’s on-chain permissions. Resume from the web app.")
        key(review) {
            HoldToConfirm(HoldVerb.Pause, "this agent", { desk.pause(review) },
                long = true, danger = true, enabled = !desk.busy)
        }
    }
}

@Composable
private fun PolicyCard(desk: AgentDesk) {
    val policy = desk.policy
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Heading("Squadron policy")
        KeyText(desk.scope.squad.value, full = true)
        desk.roster?.let {
            Panel {
                ToneTag(TagTone.Ink, "On chain")
                Text("${it.threshold} approvals required")
                Text("${it.timeLock} s execution delay")
                Note("Both RPCs · slot ${it.slot}")
            }
        }
        if (policy == null) {
            Note("No active policy is stored for this squadron.")
            return@Column
        }
        Panel {
            ToneTag(TagTone.Machine, "Advisory · version ${policy.version}")
            Text("These rules guide the agent. On-chain permissions still apply.")
            val voter = desk.roster?.permissions?.get(policy.signedBy)
            Note(if (voter != null && voter and 2 != 0) "Signature verified · current voter"
                else "Signature verified · current voting role unconfirmed")
            KeyText(policy.signedBy.value, full = true)
            Note("Policy hash")
            KeyText(policy.hash, full = true)
            HorizontalDivider()
            policy.limits.forEach { (label, value) ->
                Note(label.display())
                Text(value)
            }
            Note("Agent proposals")
            Text(if (policy.mayPropose) "Up to ${policy.perDay} per day" else "Disabled by policy")
            Text(policy.actions.joinToString(" · ").ifEmpty { "No actions listed" })
            policy.programs?.let { programs ->
                Note("Allowed programs")
                if (programs.isEmpty()) Text("None")
                programs.forEach { KeyText(it.value, full = true) }
            }
        }
    }
}

private fun LazyListScope.history(desk: AgentDesk, now: Long) {
    val rows = desk.history
    val focus = desk.focus
    item {
        Heading(if (focus == null) "Run history" else "Runs for #${focus.index.value}")
        Note("Newest first · ${rows.size} records checked")
        if (rows.isEmpty()) Note("No runs have been recorded yet.")
    }
    items(rows.filter { focus == null || it.proposal?.index == focus.index }, key = { it.id }) { row ->
        Panel {
            Text(row.status.replace('-', ' ').replaceFirstChar { it.uppercase() }, style = MaterialTheme.typography.titleMedium)
            Note("${row.trigger.display()} · ${elapsed(row.at, now)}")
            Text(row.id, style = MaterialTheme.typography.bodySmall)
            Note(row.chosen?.let { "Selected by ${it.by}" } ?: "No option chosen")
            OsButton("Review run", { desk.openRun(row.id) }, wide = true, enabled = !desk.busy)
        }
    }
    if (desk.more) item {
        OsButton("Older runs", { desk.runs(older = true) }, wide = true, enabled = !desk.busy)
    }
    if (focus == null) item {
        OsButton("Latest briefing", desk::showBriefing, wide = true, enabled = !desk.busy)
    }
}
