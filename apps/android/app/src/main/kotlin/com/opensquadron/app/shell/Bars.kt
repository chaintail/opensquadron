package com.opensquadron.app.shell

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import com.opensquadron.app.shell.theme.Glyphs
import com.opensquadron.app.shell.theme.Mark
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.Wordmark

/** Stock Material 3 top app bar on tab screens: mark, squadron header (or product title), menu. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AppBar(header: SquadronHeader?, menu: List<Feature>, nav: ShellNavigator, ruled: Boolean) {
    Column(Modifier.fillMaxWidth().testTag("shell-appbar")) {
        TopAppBar(
            title = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Mark(Modifier.size(OsSpacing.icon))
                    Spacer(Modifier.width(OsSpacing.md))
                    Box(Modifier.weight(1f, fill = false)) {
                        if (header != null) header.Header(nav) else Wordmark()
                    }
                }
            },
            actions = {
                if (menu.isNotEmpty()) MenuButton(menu, nav)
            },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = if (ruled) {
                    MaterialTheme.colorScheme.surfaceContainer
                } else {
                    MaterialTheme.colorScheme.surface
                },
            ),
            windowInsets = WindowInsets.statusBars,
        )
        if (ruled) HorizontalDivider()
    }
}

/** Stock Material 3 top app bar on pushed and menu screens: back action, then the screen title. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BackBar(feature: Feature, args: RouteArgs, nav: ShellNavigator, ruled: Boolean) {
    Column(Modifier.fillMaxWidth().testTag("shell-backbar")) {
        TopAppBar(
            navigationIcon = {
                IconButton(onClick = nav::back, modifier = Modifier.testTag("shell-back")) {
                    Icon(Glyphs.Back, contentDescription = "Back")
                }
            },
            title = { feature.BarTitle(args) },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = if (ruled) {
                    MaterialTheme.colorScheme.surfaceContainer
                } else {
                    MaterialTheme.colorScheme.surface
                },
            ),
            windowInsets = WindowInsets.statusBars,
        )
        if (ruled) HorizontalDivider()
    }
}

@Composable
private fun MenuButton(menu: List<Feature>, nav: ShellNavigator) {
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }, modifier = Modifier.testTag("shell-menu")) {
            Icon(Glyphs.More, contentDescription = "More")
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
        ) {
            menu.forEach { feature ->
                DropdownMenuItem(
                    text = { Text(text = feature.title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    onClick = {
                        open = false
                        nav.open(feature.route)
                    },
                    modifier = Modifier.testTag("shell-menu-${feature.route}"),
                )
            }
        }
    }
}

/** Stock Material 3 bottom navigation bar for top-level tab screens. */
@Composable
internal fun TabBar(tabs: List<Feature>, current: Feature, onSelect: (Feature) -> Unit) {
    NavigationBar(
        modifier = Modifier.testTag("shell-tabbar"),
        windowInsets = WindowInsets.navigationBars,
    ) {
        tabs.forEach { tab ->
            val selected = tab.route == current.route
            NavigationBarItem(
                selected = selected,
                onClick = { onSelect(tab) },
                modifier = Modifier.testTag("shell-tab-${tab.route}"),
                icon = {
                    val count = tab.badge()
                    BadgedBox(
                        badge = {
                            if (count != null && count > 0) {
                                CountBadge(count = count)
                            }
                        },
                    ) {
                        tab.glyph?.let { Icon(it, contentDescription = null) }
                    }
                },
                label = {
                    Text(
                        text = tab.title,
                        maxLines = 1,
                        softWrap = false,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
            )
        }
    }
}

/** Stock Material 3 count badge on a tab, "99+" above 99. */
@Composable
internal fun CountBadge(count: Int, modifier: Modifier = Modifier) {
    Badge(modifier = modifier.testTag("shell-badge")) {
        Text(
            text = if (count > 99) "99+" else count.toString(),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** Shown only when the build has no tab screen: the mark at 40% of the safe height, the title under it. */
@Composable
internal fun StartSurface() {
    Layout(
        content = {
            Mark(Modifier.size(OsSpacing.touchTarget))
            Wordmark()
        },
        modifier = Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .testTag("shell-start"),
    ) { measurables, constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val mark = measurables[0].measure(loose)
        val word = measurables[1].measure(loose)
        val gap = OsSpacing.md.roundToPx()
        layout(constraints.maxWidth, constraints.maxHeight) {
            val markTop = (constraints.maxHeight * 0.4f).toInt() - mark.height / 2
            mark.place((constraints.maxWidth - mark.width) / 2, markTop)
            word.place((constraints.maxWidth - word.width) / 2, markTop + mark.height + gap)
        }
    }
}
