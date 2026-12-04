package com.opensquadron.app.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsBottomHeight
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import com.opensquadron.app.shell.theme.Glyphs
import com.opensquadron.app.shell.theme.Mark
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.shell.theme.Wordmark
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

/** App bar on tab screens: mark, squadron header (or the wordmark), menu. */
@Composable
internal fun AppBar(header: SquadronHeader?, menu: List<Feature>, nav: ShellNavigator, ruled: Boolean) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(OsColor.Surface.overlay)
            .windowInsetsPadding(WindowInsets.statusBars)
            .testTag("shell-appbar"),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(OsLayout.appBar)
                .padding(start = OsLayout.gutterPhone, end = OsSpace.step1),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Mark(Modifier.size(OsLayout.icon))
            Spacer(Modifier.width(OsSpace.step3))
            Box(Modifier.weight(1f)) {
                if (header != null) header.Header(nav) else Wordmark()
            }
            if (menu.isNotEmpty()) MenuButton(menu, nav)
        }
        Rule(visible = ruled)
    }
}

/** Bar on pushed and menu screens: back, then the screen's title. */
@Composable
internal fun BackBar(feature: Feature, args: RouteArgs, nav: ShellNavigator, ruled: Boolean) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(OsColor.Surface.overlay)
            .windowInsetsPadding(WindowInsets.statusBars)
            .testTag("shell-backbar"),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(OsLayout.appBar)
                .padding(start = OsSpace.step1, end = OsLayout.gutterPhone),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BarButton(glyph = Glyphs.Back, label = "Back", tag = "shell-back", onClick = nav::back)
            Box(Modifier.weight(1f)) { feature.BarTitle(args) }
        }
        Rule(visible = ruled)
    }
}

@Composable
private fun MenuButton(menu: List<Feature>, nav: ShellNavigator) {
    var open by remember { mutableStateOf(false) }
    Box {
        BarButton(glyph = Glyphs.More, label = "More", tag = "shell-menu", onClick = { open = true })
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            shape = RoundedCornerShape(OsRadius.md),
            containerColor = OsColor.Surface.overlay,
        ) {
            menu.forEach { feature ->
                DropdownMenuItem(
                    text = {
                        Text(
                            text = feature.title,
                            style = OsTheme.text(OsType.label),
                            color = OsColor.Text.primary,
                            maxLines = 1,
                        )
                    },
                    onClick = {
                        open = false
                        nav.open(feature.route)
                    },
                    modifier = Modifier.heightIn(min = OsLayout.touchTarget).testTag("shell-menu-${feature.route}"),
                )
            }
        }
    }
}

/** A 48 dp round bar button with a 24 dp glyph; the press shows a fill step at once. */
@Composable
private fun BarButton(glyph: ImageVector, label: String, tag: String, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        Modifier
            .size(OsLayout.touchTarget)
            .clip(CircleShape)
            .background(if (pressed) OsColor.Surface.secondary else Color.Transparent)
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label }
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Icon(glyph, contentDescription = null, tint = OsColor.Icon.primary, modifier = Modifier.size(OsLayout.icon))
    }
}

/** Hairline under a bar. It keeps its 1 dp when hidden, so nothing below moves. */
@Composable
private fun Rule(visible: Boolean) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(OsStroke.hairline)
            .background(if (visible) OsColor.Line.subtle else Color.Transparent),
    )
}

/** Bottom tab bar: one equal cell per tab, the current one in ink with a mark on its top edge. */
@Composable
internal fun TabBar(tabs: List<Feature>, current: Feature, onSelect: (Feature) -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(OsColor.Surface.overlay)
            .testTag("shell-tabbar"),
    ) {
        Rule(visible = true)
        Row(
            Modifier
                .fillMaxWidth()
                .height(OsLayout.tabBar)
                .selectableGroup(),
        ) {
            tabs.forEach { tab ->
                TabCell(tab = tab, selected = tab.route == current.route, onSelect = onSelect, modifier = Modifier.weight(1f))
            }
        }
        Spacer(Modifier.windowInsetsBottomHeight(WindowInsets.navigationBars))
    }
}

@Composable
private fun TabCell(tab: Feature, selected: Boolean, onSelect: (Feature) -> Unit, modifier: Modifier) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val tint = if (selected) OsColor.Text.primary else OsColor.Text.muted
    Box(
        modifier
            .fillMaxHeight()
            .background(if (pressed) OsColor.Surface.secondary else Color.Transparent)
            .selectable(
                selected = selected,
                interactionSource = interaction,
                indication = null,
                role = Role.Tab,
                onClick = { onSelect(tab) },
            )
            .testTag("shell-tab-${tab.route}"),
        contentAlignment = Alignment.Center,
    ) {
        if (selected) {
            Box(
                Modifier
                    .align(Alignment.TopCenter)
                    .size(width = OsLayout.icon, height = OsStroke.indicator)
                    .background(OsColor.Text.primary, RoundedCornerShape(bottomStart = OsStroke.hairline, bottomEnd = OsStroke.hairline)),
            )
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.size(OsLayout.icon), contentAlignment = Alignment.Center) {
                tab.glyph?.let { Icon(it, contentDescription = null, tint = tint, modifier = Modifier.size(OsLayout.icon)) }
                val count = tab.badge()
                if (count != null && count > 0) {
                    CountBadge(
                        count = count,
                        modifier = Modifier.offset(x = OsLayout.icon / 2, y = -(OsLayout.icon / 2)),
                    )
                }
            }
            Spacer(Modifier.height(OsSpace.step1))
            Text(
                text = tab.title.uppercase(),
                style = OsTheme.text(OsType.tabLabel),
                color = tint,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Clip,
            )
        }
    }
}

/** Count on a tab, "99+" above 99. Its height is the badge type's line height. */
@Composable
internal fun CountBadge(count: Int, modifier: Modifier = Modifier) {
    val role = OsType.badge
    val height: Dp = with(LocalDensity.current) { (role.size * role.lineHeight.value).toDp() }
    Box(
        modifier
            .heightIn(min = height)
            .widthIn(min = height)
            .background(OsColor.You.base, RoundedCornerShape(OsRadius.pill))
            .padding(horizontal = OsSpace.step1)
            .testTag("shell-badge"),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = if (count > 99) "99+" else count.toString(),
            style = OsTheme.text(role),
            color = OsColor.Text.inverse,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** Shown only when the build has no tab screen: the mark at 40% of the safe height, the wordmark under it. */
@Composable
internal fun StartSurface() {
    Layout(
        content = {
            Mark(Modifier.size(OsLayout.icon * 2))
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
        val gap = OsSpace.step3.roundToPx()
        layout(constraints.maxWidth, constraints.maxHeight) {
            val markTop = (constraints.maxHeight * 0.4f).toInt() - mark.height / 2
            mark.place((constraints.maxWidth - mark.width) / 2, markTop)
            word.place((constraints.maxWidth - word.width) / 2, markTop + mark.height + gap)
        }
    }
}
