package com.opensquadron.app.feature.limits

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.members.ChangeRequest
import com.opensquadron.app.feature.members.GovernanceDestination
import com.opensquadron.app.feature.members.GovernancePage
import com.opensquadron.app.feature.members.GovernanceSnapshot
import com.opensquadron.app.feature.members.LimitPrecision
import com.opensquadron.app.feature.members.LimitTerms
import com.opensquadron.app.feature.members.NO_LIMITS_READ
import com.opensquadron.app.feature.members.PermissionsNotice
import com.opensquadron.app.feature.members.canPropose
import com.opensquadron.app.feature.members.mintPrecision
import com.opensquadron.app.feature.members.snapshot
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.model.Address

object LimitsFeature : Feature {
    override val route = "limits"
    override val title = "Spending limits"
    override val screenId = "s26"
    override val order = 12
    override val placement = Placement.Menu

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        GovernanceDestination(nav = nav) { flow, session ->
            val id = requireNotNull(session.active)
            val rpc = flow.workflow.rpc
            val snapshot = flow.snapshot
            var amounts by remember(flow) { mutableStateOf(emptyMap<String, LimitPrecision>()) }
            var draft by remember(flow, snapshot) { mutableStateOf<LimitDraft?>(null) }
            fun edit(next: LimitDraft?) {
                flow.issue = null
                draft = next
            }
            BackHandler(enabled = draft != null && flow.review == null && flow.busy == null && flow.result == null) { edit(null) }
            GovernancePage(flow, nav, load = {
                val account = rpc.snapshot(id)
                amounts = rpc.existingPrecisions(account)
                flow.snapshot = account
            }) {
                if (snapshot != null) {
                    val actor = session.member
                    val form = draft
                    if (form == null || actor == null) {
                        LimitsBody(snapshot, actor, nav, amounts, flow::reload, { edit(LimitDraft()) }) { address ->
                            if (actor != null) flow.propose(snapshot, actor,
                                ChangeRequest(StoredConfigAction.RemoveSpendingLimit(address)))
                        }
                    } else {
                        LimitForm(snapshot, form, form.mint?.let { amounts[it] }, ::edit, verify = { mint ->
                            flow.launch("Checking token with both providers…") {
                                rpc.mainnet()
                                val read = rpc.verified(listOf(mint), snapshot.slot)
                                amounts = amounts + (mint to mintPrecision(mint, read[mint]))
                            }
                        }, review = { flow.propose(snapshot, actor, it) })
                    }
                }
            }
        }
    }
}

@Composable
internal fun LimitsBody(
    snapshot: GovernanceSnapshot,
    actor: Address?,
    nav: ShellNavigator,
    amounts: Map<String, LimitPrecision>,
    reload: () -> Unit,
    add: () -> Unit,
    revoke: (String) -> Unit,
) {
    val limits = snapshot.limits
    val allowed = snapshot.roster.canPropose(actor)
    Panel(Modifier.testTag("s26")) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Note("Direct spending", Modifier.weight(1f))
            TextButton(onClick = reload, modifier = Modifier.testTag("s26-refresh")) { Text("Refresh") }
        }
        Text(when (val count = limits?.entries?.size) {
            null -> "Limits unavailable"
            0 -> "No limits set"
            1 -> "1 spending limit"
            else -> "$count spending limits"
        }, style = MaterialTheme.typography.headlineSmall)
        Note("These members can spend from a vault without a vote or time lock. The cap is shared by all listed spenders.")
        PermissionsNotice(snapshot, actor, nav)
        if (limits == null) Message(NO_LIMITS_READ)
        else if (allowed) OsButton("Add spending limit", add, Modifier.testTag("s26-add"), tone = ButtonTone.Pass, wide = true)
    }
    val members = snapshot.roster.members.map { it.key }.toSet()
    for (entry in limits?.entries.orEmpty()) key(entry.address) {
        val data = entry.data
        val precision = amounts[data.mint]
        Panel(Modifier.testTag("s26-limit-${entry.address}")) {
            LimitTerms(data.multisig, data.vaultIndex, data.mint, data.amount, data.period,
                data.members, data.destinations, precision)
            if (precision == null) Note("Token precision unavailable. Amounts are in base units.")
            if (data.members.any { it !in members }) Message("This list includes a key outside the squadron.")
            Heading("Recorded balance")
            Text(precision?.format(data.remainingAmount) ?: "${data.remainingAmount} base units")
            if (precision != null) Note("${data.remainingAmount} base units")
            if (data.period == 0) Note("One-time cap. This amount never resets.")
            else {
                Note("Last reset · ${resetTime(data.lastReset)}")
                Note("The next use after the window ends resets the cap. Unused amounts don’t carry over.")
            }
            Note("Limit account")
            KeyText(entry.address, full = true)
            if (allowed) {
                OsButton("Review removal", { revoke(entry.address) }, Modifier.testTag("s26-remove-${entry.address}"), wide = true)
            }
        }
    }
    if (limits != null) Note("Solana mainnet · Verified on both providers at slot ${limits.slot}")
    KeyText(snapshot.address.value, full = true)
}
