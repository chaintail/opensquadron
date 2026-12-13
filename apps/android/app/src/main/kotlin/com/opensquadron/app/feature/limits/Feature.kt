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
import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.addressbook.rememberBook
import com.opensquadron.app.feature.addressbook.rememberContacts
import com.opensquadron.app.feature.members.NATIVE
import com.opensquadron.app.feature.members.periodLabel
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
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.ui.semantics.clearAndSetSemantics
import opensquadron.chaincore.tx.wire.SquadsPda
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
                        val contacts = rememberContacts(rememberBook(id))
                        LimitsBody(snapshot, actor, nav, amounts, flow::reload, { edit(LimitDraft()) }, { address ->
                            if (actor != null) flow.propose(snapshot, actor,
                                ChangeRequest(StoredConfigAction.RemoveSpendingLimit(address)))
                        }, contacts)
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
    contacts: List<Contact> = emptyList(),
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
        Note("Listed spenders share a cap and can pay without a vote or time lock.")
        PermissionsNotice(snapshot, actor, nav)
        if (limits == null) Message(NO_LIMITS_READ)
        else if (allowed) OsButton("Add spending limit", add, Modifier.testTag("s26-add"), tone = ButtonTone.Pass, wide = true)
    }
    val members = snapshot.roster.members.map { it.key }.toSet()
    val names = remember(contacts) { contacts.associateBy { it.address.value } }
    fun label(key: String): String {
        val name = if (key == actor?.value) "You" else names[key]?.name
        return if (name == null) Fmt.shortKey(key) else "$name · ${Fmt.shortKey(key)}"
    }
    for (entry in limits?.entries.orEmpty()) key(entry.address) {
        val data = entry.data
        val precision = amounts[data.mint]
        var expanded by remember(entry) { mutableStateOf(false) }
        val cap = precision?.format(data.amount) ?: "${data.amount} base units"
        val remaining = precision?.format(data.remainingAmount) ?: "${data.remainingAmount} base units"
        val window = recordedWindow(data.lastReset, data.period)
        Panel(Modifier.testTag("s26-limit-${entry.address}")) {
            val per = if (data.period == 0) "One-time cap" else "Cap per ${periodLabel(data.period)}"
            Note("Vault ${data.vaultIndex} · $per")
            Text(cap, style = MaterialTheme.typography.headlineSmall)
            if (data.mint != NATIVE) Note("Mint · ${Fmt.shortKey(data.mint)}")
            if (data.amount != "0") {
                val ratio = Fmt.ratioBetween(data.remainingAmount, "0", data.amount)
                LinearProgressIndicator(progress = { ratio }, modifier = Modifier.fillMaxWidth().clearAndSetSemantics { })
            }
            Text("Recorded remaining · $remaining", style = MaterialTheme.typography.titleMedium)
            if (precision == null) Note("Token precision unavailable. Amounts are in base units.")
            if (data.period == 0) Note(if (data.remainingAmount == "0") "This one-time cap is exhausted."
                else "This one-time cap never resets.")
            else {
                if (window != null) Note("Recorded window · ${window.interval()}")
                else Note("Recorded window unavailable.")
                Note("The first payment after the window ends resets the cap. Unused amounts don’t carry over.")
            }
            Note("Can spend")
            if (data.members.isEmpty()) Message("No spending wallets listed.")
            data.members.forEach { Text(label(it)) }
            if (data.members.any { it !in members }) Message("This list includes a key outside the squadron.")
            if (data.destinations.isEmpty()) Message("Any recipient can be paid.")
            else {
                Note("Allowed recipients")
                data.destinations.forEach { Text(label(it)) }
            }
            TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("s26-show-${entry.address}")) {
                Text(if (expanded) "Hide details" else "Full addresses and details")
            }
            if (expanded) {
                Heading("Accounts")
                Note("Vault ${data.vaultIndex}")
                KeyText(SquadsPda.vault(data.multisig, data.vaultIndex).pubkey, full = true)
                if (data.mint != NATIVE) {
                    Note("Token mint")
                    KeyText(data.mint, full = true)
                }
                Note("Can spend")
                data.members.forEach { KeyText(it, full = true) }
                if (data.destinations.isNotEmpty()) {
                    Note("Allowed recipients")
                    data.destinations.forEach { KeyText(it, full = true) }
                }
                Note("Limit account")
                KeyText(entry.address, full = true)
                Note("Cap · ${data.amount} base units")
                Note("Recorded remaining · ${data.remainingAmount} base units")
                if (data.period != 0) {
                    Note("Last reset · Unix ${data.lastReset}")
                    if (window != null) Note("Window end · Unix ${window.end.epochSecond}")
                }
            }
            if (allowed) {
                OsButton("Review removal", { revoke(entry.address) }, Modifier.testTag("s26-remove-${entry.address}"), wide = true)
            }
        }
    }
    if (limits != null) Note("Solana mainnet · Verified on both providers at slot ${limits.slot}")
    KeyText(snapshot.address.value)
}
