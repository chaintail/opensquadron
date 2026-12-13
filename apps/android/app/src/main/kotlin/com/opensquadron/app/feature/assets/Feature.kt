package com.opensquadron.app.feature.assets

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.List
import androidx.compose.runtime.Composable
import com.opensquadron.app.feature.home.TreasuryDestination
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator

object AssetsFeature : Feature {
    override val route = "assets"
    override val title = "Assets"
    override val placement = Placement.Tab
    override val order = 10
    override val screenId = "s06"
    override val glyph = Icons.Filled.List

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) = TreasuryDestination(nav, assets = true)
}
