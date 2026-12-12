package com.opensquadron.app.feature.more

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.ui.kit.Fmt

/** Secondary destinations follow the generated registry. A bookmark never grants a permission. */
object MoreFeature : Feature {
    override val route = "more"
    override val title = "More"
    override val screenId = "more"
    override val placement = Placement.Tab
    override val order = 40
    override val glyph = Icons.Filled.MoreVert

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val current = session.current
        val summary = current?.let {
            listOfNotNull(it.name, Fmt.shortKey(it.address.value)).joinToString(" · ")
        }
        val groups = moreGroups(
            available = ShellRegistry.features,
            current = summary,
            member = session.member?.let { Fmt.shortKey(it.value) },
        )
        Page {
            for (section in groups) {
                Heading(section.title)
                Panel(Modifier.testTag("more-group-" + section.id)) {
                    for (item in section.entries) {
                        if (item != section.entries.first()) HorizontalDivider()
                        NavRow(item.title, item.detail, "more-" + item.route) { nav.open(item.route) }
                    }
                }
            }
        }
    }
}

internal data class MoreItem(val route: String, val title: String, val detail: String)
internal data class MoreGroup(val id: String, val title: String, val entries: List<MoreItem>)

/** Links requiring a vault are omitted until a squadron has actually been opened. */
internal fun moreGroups(available: List<Feature>, current: String?, member: String?): List<MoreGroup> {
    val routes = available.map { it.route }.toSet()
    val result = mutableListOf<MoreGroup>()
    fun group(id: String, title: String, entries: List<MoreItem>) {
        val links = entries.filter { it.route in routes }
        if (links.isNotEmpty()) result += MoreGroup(id, title, links)
    }
    group("squadron", "Squadron", listOfNotNull(
        MoreItem("squadrons", if (current == null) "Open a squadron" else "Switch squadron",
            current ?: "Open by address, link or QR code"),
        if (member == null) null else MoreItem("create", "Create a squadron", "Choose members and approvals"),
    ))
    if (current != null) {
        group("treasury", "Treasury", listOf(
            MoreItem("activity", "Activity", "Transfers and completed actions"),
            MoreItem("members", "Members", "Permissions and approval rules"),
            MoreItem("limits", "Spending limits", "Who can spend without a vote"),
            MoreItem("health", "Squadron health", "Review your setup"),
            MoreItem("positions", "Positions", "Open positions by venue"),
            MoreItem("risk", "Risk", "Exposure and reserves"),
            MoreItem("agents", "Agents", "Review activity and proposed actions"),
        ))
        group("payments", "Payments", listOf(
            MoreItem("addressbook", "Address book", "Recipients saved for this squadron"),
            MoreItem("swap", "Swap", "Propose a token exchange"),
        ))
    }
    group("personal", "Personal", listOf(
        MoreItem("connect", if (member == null) "Connect a wallet" else "Wallet", member ?: "Find squadrons with your signing key"),
        MoreItem("notifications", "Notifications", "Manage alerts on this device"),
        MoreItem("settings", "Settings", "Network, explorer and app lock"),
    ))
    return result
}
