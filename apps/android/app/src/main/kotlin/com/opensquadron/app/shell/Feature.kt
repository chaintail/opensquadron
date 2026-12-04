package com.opensquadron.app.shell

import android.net.Uri
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import com.opensquadron.app.shell.theme.OsTheme
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsType

/** Where a screen sits in the shell. */
enum class Placement {
    /** In the bottom tab bar, ordered by [Feature.order]. */
    Tab,

    /** In the app bar menu, ordered by [Feature.order]; opens as a pushed screen. */
    Menu,

    /** Opened by another screen or by a link; never listed. */
    Pushed,
}

/**
 * One screen. Every `feature/<name>/Feature.kt` declares one top-level object implementing this,
 * in package `com.opensquadron.app.feature.<name>`. The generated `ShellRegistry` lists them and the shell
 * builds navigation from that list, so adding a folder adds the screen.
 */
interface Feature {
    /** Navigation route, arguments in braces: `"home"`, `"proposal/{multisig}/{index}"`. */
    val route: String

    /** Tab label, menu item and back bar title, sentence case. */
    val title: String

    val placement: Placement

    /** Position among screens of the same placement; lower comes first. */
    val order: Int get() = 0

    /** Screen id from the screen spec, used as the root test tag: `"s05"`. */
    val screenId: String

    /** Tab glyph on a 24 dp grid, tinted by the shell. */
    val glyph: ImageVector? get() = null

    /**
     * Link paths that open this screen, with the route's argument names in braces:
     * `"/s/{multisig}/p/{index}"`. Each opens as `opensquadron://s/...` and as `https://<web host>/s/...`.
     */
    val links: List<String> get() = emptyList()

    /** Count on the tab, or null for none. */
    @Composable
    fun badge(): Int? = null

    /** Title in the back bar of a pushed screen. */
    @Composable
    fun BarTitle(args: RouteArgs) {
        Text(
            text = title,
            style = OsTheme.text(OsType.heading),
            color = OsColor.Text.primary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }

    @Composable
    fun Screen(args: RouteArgs, nav: ShellNavigator)
}

/**
 * A feature that also implements this supplies the app bar title on tab screens: the squadron
 * name and its threshold, opening the squadron list on tap. Without one the bar shows the wordmark.
 */
interface SquadronHeader {
    @Composable
    fun Header(nav: ShellNavigator)
}

/** Route arguments of the current screen, already decoded. */
class RouteArgs(private val values: Map<String, String>) {
    operator fun get(name: String): String =
        values[name] ?: throw IllegalArgumentException("route has no argument \"$name\"")

    fun optional(name: String): String? = values[name]

    companion object {
        val None = RouteArgs(emptyMap())
    }
}

interface ShellNavigator {
    /** Opens a route with its arguments filled in; see [Feature.routeTo]. */
    fun open(route: String)

    /** Goes back one screen; does nothing on the first screen. */
    fun back()
}

private val argument = Regex("\\{([^}/]+)\\}")

/** Names of the arguments in a route or link pattern, in order. */
fun argumentNames(pattern: String): List<String> = argument.findAll(pattern).map { it.groupValues[1] }.toList()

/** This feature's route with every argument filled in and encoded. */
fun Feature.routeTo(vararg values: Pair<String, String>): String {
    val given = values.toMap()
    return argument.replace(route) { match ->
        val name = match.groupValues[1]
        Uri.encode(given[name] ?: throw IllegalArgumentException("$route needs \"$name\""))
    }
}
