package com.opensquadron.app.feature.members

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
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
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.health.HealthFeature
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.parseRecipient
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.model.Address

object MembersFeature : Feature {
    override val route = "members"
    override val title = "Members"
    override val screenId = "s12"
    override val order = 10
    override val placement = Placement.Menu

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        GovernanceDestination(nav = nav) { flow, session ->
            val id = requireNotNull(session.active)
            val snapshot = flow.snapshot
            var draft by remember(flow, snapshot) { mutableStateOf<MemberDraft?>(null) }
            fun edit(next: MemberDraft?) { flow.issue = null; draft = next }
            BackHandler(enabled = draft != null && flow.review == null && flow.busy == null && flow.result == null) { edit(null) }
            GovernancePage(flow, nav, load = { flow.snapshot = flow.workflow.rpc.snapshot(id) }) {
                if (snapshot != null) {
                    val active = draft
                    val actor = session.member
                    if (active == null || actor == null) {
                        MembersBody(snapshot, actor, nav, flow::reload, ::edit)
                    } else key(active.kind) {
                        MemberChangeForm(snapshot, active, ::edit) {
                            flow.propose(snapshot, actor, it)
                        }
                    }
                }
            }
        }
    }
}

internal enum class MemberChange(val title: String) {
    ADD("Add a member"), ROLES("Change permissions"), REMOVE("Remove a member"),
    THRESHOLD("Change threshold"), LOCK("Change time lock"), RENT("Change rent collector"),
}

internal enum class Collector { VAULT, CUSTOM, NONE }

internal data class MemberDraft(
    val kind: MemberChange,
    val input: String = "",
    val mask: Int = 1,
    val automated: Boolean = false,
    val human: Boolean = false,
    val collector: Collector = Collector.VAULT,
) {
    fun request(snapshot: GovernanceSnapshot): ChangeRequest {
        val action = when (kind) {
            MemberChange.ADD, MemberChange.ROLES -> {
                val key = parseSigner(input)?.value ?: throw SendStop("Enter a valid signing wallet address.")
                addMember(key, if (automated) 1 else mask)
            }
            MemberChange.REMOVE -> StoredConfigAction.RemoveMember(input)
            MemberChange.THRESHOLD -> {
                val threshold = input.toIntOrNull()?.takeIf { it.toString() == input && it in 1..snapshot.roster.voters }
                    ?: throw SendStop("Enter a whole number from 1 to ${snapshot.roster.voters}.")
                StoredConfigAction.ChangeThreshold(threshold)
            }
            MemberChange.LOCK -> StoredConfigAction.SetTimeLock(parseDelay(input))
            MemberChange.RENT -> StoredConfigAction.SetRentCollector(when (collector) {
                Collector.VAULT -> snapshot.vaultZero
                Collector.NONE -> null
                Collector.CUSTOM -> parseRecipient(input)?.value ?: throw SendStop("Enter a valid rent collector.")
            })
        }
        return ChangeRequest(action, replacePermissions = kind == MemberChange.ROLES, confirmedHuman = human && !automated)
    }
}

@Composable
internal fun PermissionsNotice(account: GovernanceSnapshot, actor: Address?, nav: ShellNavigator) {
    val roster = account.roster
    when {
        roster.controlled -> {
            Message(AUTHORITY)
            KeyText(roster.configAuthority, full = true)
        }
        actor == null -> {
            Note("You’re watching. Connect a wallet with proposal permission to request changes.")
            OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
        }
        !roster.canPropose(actor) -> {
            Note(NOT_PROPOSER)
            OsButton("Change wallet", { nav.open(ConnectFeature.route) }, wide = true)
        }
    }
}

@Composable
internal fun MembersBody(
    account: GovernanceSnapshot, actor: Address?, nav: ShellNavigator, reload: () -> Unit,
    edit: (MemberDraft) -> Unit,
) {
    val roster = account.roster
    val canPropose = roster.canPropose(actor)
    var search by remember(account) { mutableStateOf("") }
    Panel(Modifier.testTag("s12")) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Note("Approvals needed", Modifier.weight(1f))
            TextButton(onClick = reload, modifier = Modifier.testTag("s12-refresh")) { Text("Refresh") }
        }
        Text("${roster.threshold} of ${roster.voters} voters", style = MaterialTheme.typography.headlineSmall)
        Note("${roster.members.size} members · ${durationLabel(roster.timeLock)} before execution")
        PermissionsNotice(account, actor, nav)
        if (canPropose) OsButton("Add member", { edit(MemberDraft(MemberChange.ADD)) },
            Modifier.testTag("s12-add"), tone = ButtonTone.Pass, wide = true)
        NavRow("Squadron health", "Check access and signing risks", "s12-health") { nav.open(HealthFeature.route) }
    }
    Panel {
        Heading("Rules")
        if (canPropose) {
            NavRow("Voting threshold", "${roster.threshold} of ${roster.voters}", "s12-threshold") {
                edit(MemberDraft(MemberChange.THRESHOLD, roster.threshold.toString()))
            }
            NavRow("Time lock", durationLabel(roster.timeLock), "s12-lock") {
                edit(MemberDraft(MemberChange.LOCK, roster.timeLock.toString()))
            }
            NavRow("Rent collector", roster.rentCollector?.let { "Change recipient" } ?: NO_COLLECTOR, "s12-collector") {
                edit(MemberDraft(MemberChange.RENT))
            }
        } else {
            Note("Approval threshold · ${roster.threshold} of ${roster.voters}")
            Note("Time lock · ${durationLabel(roster.timeLock)}")
            Note(if (roster.rentCollector == null) NO_COLLECTOR else "Rent collector")
        }
        roster.rentCollector?.let { KeyText(it, full = true) }
        if (!roster.controlled) Note("Members control changes. There is no separate configuration authority.")
        if (ShellRegistry.features.any { it.route == "limits" }) {
            NavRow("Spending limits", account.limits?.let { "${it.entries.size} configured" } ?: "Full list unavailable",
                "s12-limits") { nav.open("limits") }
        }
    }
    Heading("Wallets")
    Note("Permissions are on chain. A public key alone can’t tell you who controls it.")
    if (roster.members.size > 4) PolicyField("Find an address", search, "s12-find") { search = it }
    val members = roster.members.sortedByDescending { it.key == actor?.value }.filter { it.key.contains(search.trim()) }
    if (members.isEmpty()) Note("No matching member.")
    for (member in members) key(member.key) {
        Panel(Modifier.testTag("s12-member-${member.key}")) {
            if (member.key == actor?.value) ToneTag(TagTone.You, "You")
            Text(roleText(member.permissions.mask), style = MaterialTheme.typography.titleMedium)
            KeyText(member.key, full = true)
            val count = account.limits?.entries?.count { member.key in it.data.members }
            if (count != null && count > 0) Note("Can spend through $count " + if (count == 1) "limit." else "limits.")
            if (canPropose) {
                NavRow("Permissions", "Propose a change", "s12-roles-${member.key}") {
                    edit(MemberDraft(MemberChange.ROLES, member.key, member.permissions.mask))
                }
                TextButton(onClick = { edit(MemberDraft(MemberChange.REMOVE, member.key)) },
                    modifier = Modifier.testTag("s12-remove-${member.key}")) { Text("Remove member") }
            }
        }
    }
    if (account.limits == null) Note("Spending limits couldn’t be verified. Removal and permission changes are paused.")
    Note("Solana mainnet · Both providers verified this squadron at slot ${account.slot}")
    KeyText(account.address.value, full = true)
}

@Composable
internal fun MemberChangeForm(
    snapshot: GovernanceSnapshot, draft: MemberDraft, change: (MemberDraft?) -> Unit, review: (ChangeRequest) -> Unit,
) {
    var error by remember(draft) { mutableStateOf<String?>(null) }
    Heading(draft.kind.title)
    Panel {
        when (draft.kind) {
            MemberChange.ADD, MemberChange.ROLES -> {
                if (draft.kind == MemberChange.ADD) {
                    PolicyField("Signing address", draft.input, "s12-key", lines = 2) {
                        change(draft.copy(input = it, human = false))
                    }
                    AddressReadback(draft.input)
                } else {
                    KeyText(draft.input, full = true)
                    Note("Changing permissions removes this member and adds the key back in one proposal.")
                }
                PermissionEditor(draft.mask, draft.automated, "s12-role",
                    onMask = { change(draft.copy(mask = it, human = false)) },
                    onAutomation = { change(draft.copy(mask = 1, automated = it, human = false)) })
                if (!draft.automated && draft.mask and 6 != 0) {
                    PolicyCheck("I verified a person controls this signing key", draft.human, "s12-human") {
                        change(draft.copy(human = it))
                    }
                }
            }
            MemberChange.REMOVE -> {
                KeyText(draft.input, full = true)
                val current = snapshot.roster.members.singleOrNull { it.key == draft.input }
                Note("Current permissions · ${current?.let { roleText(it.permissions.mask) } ?: CHANGED}")
                Note("The change takes effect only after members approve and execute this proposal.")
            }
            MemberChange.THRESHOLD -> {
                Note("Current · ${snapshot.roster.threshold} of ${snapshot.roster.voters} voters")
                PolicyField("Approvals required", draft.input, "s12-votes", numeric = true) { change(draft.copy(input = it)) }
                Note("Only members with Vote permission count toward the threshold.")
                if (draft.input == "1") Message("One voter can approve alone.")
            }
            MemberChange.LOCK -> {
                Note("Current · ${durationLabel(snapshot.roster.timeLock)}")
                TimeLockField(draft.input, "s12-delay") { change(draft.copy(input = it)) }
            }
            MemberChange.RENT -> {
                Note("Send reclaimed account rent to")
                for ((value, label) in listOf(Collector.VAULT to "Vault 0", Collector.CUSTOM to "Another address",
                    Collector.NONE to "Disable collection")) {
                    OsButton(label, { change(draft.copy(collector = value, input = "")) },
                        tone = if (value == draft.collector) ButtonTone.Primary else ButtonTone.Secondary, wide = true)
                }
                when (draft.collector) {
                    Collector.VAULT -> KeyText(snapshot.vaultZero, full = true)
                    Collector.NONE -> Message(NO_COLLECTOR)
                    Collector.CUSTOM -> {
                        PolicyField("Collector address", draft.input, "s12-rent-key", lines = 2) { change(draft.copy(input = it)) }
                        AddressReadback(draft.input, requireSigner = false)
                    }
                }
            }
        }
    }
    val removing = draft.kind == MemberChange.REMOVE || draft.kind == MemberChange.ROLES
    if (removing) {
        val limits = snapshot.limits?.entries?.filter { draft.input in it.data.members }
        if (limits == null) Message(NO_LIMITS_READ)
        else if (limits.isNotEmpty()) {
            Message("This removes every spending limit shared with this key, including other members’ access.")
            limits.forEach { KeyText(it.address, full = true) }
        }
        Note("Approved vault proposals may still execute after this change.")
    }
    error?.let { Message(it) }
    OsButton("Review proposal", {
        try { review(draft.request(snapshot)) } catch (failure: SendStop) { error = failure.detail }
    }, Modifier.testTag("s12-review"), tone = ButtonTone.Pass, wide = true, enabled = !removing || snapshot.limits != null)
    OsButton("Cancel", { change(null) }, wide = true)
}
