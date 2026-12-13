package com.opensquadron.app.feature.open

import androidx.compose.runtime.Composable
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.squadrons.SquadronLink
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator

/** Pushed entry because tab routes cannot accept arguments. Arrival alone never changes selection. */
object OpenFeature : Feature {
    override val route = "open/{multisig}"
    override val title = "Open squadron"
    override val placement = Placement.Pushed
    override val screenId = "s03-link"
    override val links = listOf(AppLink.SQUADRON_LINK_PATTERN)

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        SquadronLink(raw = args.optional("multisig").orEmpty(), nav = nav)
    }
}
