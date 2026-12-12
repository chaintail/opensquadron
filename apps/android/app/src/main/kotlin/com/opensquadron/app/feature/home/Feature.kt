package com.opensquadron.app.feature.home

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.runtime.Composable
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator

object HomeFeature : Feature {
    override val route = "home"
    override val title = "Home"
    override val placement = Placement.Tab
    override val order = 0
    override val screenId = "s05"
    override val glyph = Icons.Filled.Home

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) = TreasuryDestination(nav, assets = false)
}
