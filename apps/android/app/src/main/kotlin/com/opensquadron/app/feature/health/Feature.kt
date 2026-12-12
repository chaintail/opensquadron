package com.opensquadron.app.feature.health

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.members.DeviceGovernanceRpc
import com.opensquadron.app.feature.members.GovernanceProblem
import com.opensquadron.app.feature.members.GovernanceSnapshot
import com.opensquadron.app.feature.members.MembersFeature
import com.opensquadron.app.feature.members.snapshot
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import opensquadron.chaincore.model.U64

object HealthFeature : Feature {
    override val route = "health"
    override val title = "Squadron health"
    override val screenId = "s13"
    override val order = 11
    override val placement = Placement.Menu

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val id = session.active
        if (id == null) Page {
            Note("Choose a squadron to review signing risks.")
            OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
        } else key(id, session.endpoints) {
            var reload by remember { mutableIntStateOf(0) }
            var snapshot by remember(reload) { mutableStateOf<GovernanceSnapshot?>(null) }
            var failure by remember(reload) { mutableStateOf<String?>(null) }
            LaunchedEffect(reload) {
                try {
                    snapshot = DeviceGovernanceRpc(session.endpoints).snapshot(id)
                } catch (e: Exception) {
                    failure = transferProblem(e)
                }
            }
            Page {
                val current = snapshot
                val issue = failure
                when {
                    current != null -> HealthBody(current, nav) { reload++ }
                    issue != null -> GovernanceProblem(issue, { reload++ }, nav)
                    else -> Note("Checking policies and recent proposals with both providers…")
                }
            }
        }
    }
}

@Composable
internal fun HealthBody(snapshot: GovernanceSnapshot, nav: ShellNavigator, reload: () -> Unit) {
    val checks = remember(snapshot) { healthChecks(snapshot) }
    val coverage = remember(snapshot) { scanCoverage(snapshot) }
    var expanded by remember(snapshot) { mutableStateOf(false) }
    val attention = checks.count { it.tone == TagTone.Stop || it.tone == TagTone.Review }
    val missing = checks.count { it.tone == TagTone.Muted }
    Panel(Modifier.testTag("s13")) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Note("${checks.size} policy checks", Modifier.weight(1f))
            TextButton(onClick = reload, modifier = Modifier.testTag("s13-refresh")) { Text("Refresh") }
        }
        Text(when (attention) {
            0 -> "No risks found in completed checks"
            1 -> "1 needs attention"
            else -> "$attention need attention"
        }, style = MaterialTheme.typography.headlineSmall)
        if (missing > 0) Note("$missing incomplete. Review missing evidence before signing.")
        Note(coverage.roster)
        Note(coverage.proposals, Modifier.testTag("s13-coverage"))
        TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("s13-scan")) {
            Text(if (expanded) "Hide scan details" else "What was scanned?")
        }
        if (expanded) {
            Note(coverage.instructions)
            Note("Signature history and member nonce accounts weren’t scanned.")
            if (coverage.missing > 0 && snapshot.recent != null) {
                Note("${coverage.missing} numbers had no proposal account. Closed accounts can’t be inspected.")
            }
            Note("Roster slot ${snapshot.slot}")
            KeyText(snapshot.address.value, full = true)
        }
    }
    val sorted = checks.withIndex().sortedBy { when (it.value.tone) {
        TagTone.Stop -> 0
        TagTone.Review -> 1
        TagTone.Muted -> 2
        else -> 3
    } }
    for ((index, check) in sorted) key(index) {
        Panel(Modifier.testTag("s13-h${index + 1}")) {
            ToneTag(check.tone, when (check.tone) {
                TagTone.Stop -> "High risk"
                TagTone.Review -> "Review"
                TagTone.Muted -> "Incomplete"
                else -> "Checked"
            })
            Heading(check.title)
            Text(check.summary)
            check.address?.let { KeyText(it, full = true) }
            for (number in check.proposals) {
                val route = AppLinks.resolveRoute(AppLink.Proposal(snapshot.address, U64(number)), ShellRegistry.features)
                if (route == null) Note("Proposal #$number")
                else NavRow("Proposal #$number", null, "s13-$index-$number") { nav.open(route) }
            }
            if (index == 3 && ShellRegistry.features.any { it.route == "limits" }) {
                NavRow("Spending limits", null, "s13-limits") { nav.open("limits") }
            }
            if (index == 1) NavRow("Members and permissions", null, "s13-members") { nav.open(MembersFeature.route) }
        }
    }
}
