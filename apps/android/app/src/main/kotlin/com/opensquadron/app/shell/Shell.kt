package com.opensquadron.app.shell

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.core.util.Consumer
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import androidx.navigation.navDeepLink
import com.opensquadron.app.shell.theme.OsSpacing

/** Route of the surface shown when the build has no tab screen. */
internal const val START_ROUTE = "shell/start"

/** Link scheme of section 4.5: `opensquadron://s/<multisig>/p/<index>`. */
internal const val APP_SCHEME = "opensquadron"

/**
 * The app frame: app bar or back bar, the screen, and the tab bar. Every screen comes from
 * [features]; the shell names none of them.
 */
@Composable
fun Shell(features: List<Feature>, webHost: String) {
    val layout = remember(features) { ShellLayout(features) }
    val navController = rememberNavController()
    val navigator = remember(navController, layout) { ShellNavigation(navController, layout) }
    val entry by navController.currentBackStackEntryAsState()
    val current = entry?.destination?.route?.let(layout.byRoute::get)
    val motion = rememberShellMotion()
    val ruleAfterPx = with(LocalDensity.current) { OsSpacing.xs.toPx() }
    val scroll = remember { ScrollEdge(ruleAfterPx) }
    LaunchedEffect(entry?.id) { scroll.reset() }
    LinksFromNewIntents(navController)

    val showTabBar = current?.placement == Placement.Tab && layout.tabs.size >= 2
    val showTopBar = current != null

    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
    ) {
        when {
            current == null -> Unit
            current.placement == Placement.Tab ->
                AppBar(header = layout.header, menu = layout.menu, nav = navigator, ruled = scroll.scrolled)
            else -> BackBar(feature = current, args = entry.routeArgs(current), nav = navigator, ruled = scroll.scrolled)
        }
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .consumeWindowInsets(if (showTopBar) WindowInsets.statusBars else WindowInsets(0))
                .consumeWindowInsets(if (showTabBar) WindowInsets.navigationBars else WindowInsets(0))
                .nestedScroll(scroll),
        ) {
            NavHost(
                navController = navController,
                startDestination = layout.start,
                enterTransition = { motion.enter(layout.placementOf(targetState)) },
                exitTransition = { motion.exitUnder(layout.placementOf(targetState)) },
                popEnterTransition = { motion.popEnterUnder() },
                popExitTransition = { motion.popExit(layout.placementOf(initialState)) },
            ) {
                if (layout.tabs.isEmpty()) {
                    composable(START_ROUTE) { StartSurface() }
                }
                layout.features.forEach { feature ->
                    composable(
                        route = feature.route,
                        arguments = argumentNames(feature.route).map { name ->
                            navArgument(name) { type = NavType.StringType }
                        },
                        deepLinks = feature.links.flatMap { path ->
                            linkPatterns(path, webHost).map { pattern -> navDeepLink { uriPattern = pattern } }
                        },
                    ) { backStackEntry ->
                        Box(Modifier.fillMaxSize().testTag(feature.screenId)) {
                            feature.Screen(backStackEntry.routeArgs(feature), navigator)
                        }
                    }
                }
            }
        }
        if (showTabBar) {
            TabBar(tabs = layout.tabs, current = current, onSelect = { navigator.openTab(it.route) })
        }
    }
}

/** The two forms of a link path: the app scheme and the https host (section 4.5). */
internal fun linkPatterns(path: String, webHost: String): List<String> {
    require(path.startsWith("/")) { "link path must start with /: $path" }
    return listOf("$APP_SCHEME:/$path", "https://$webHost$path")
}

/** The features sorted into the places the shell shows them. */
internal class ShellLayout(all: List<Feature>) {
    val features: List<Feature> = all
    val byRoute: Map<String, Feature> = all.associateBy { it.route }
    val tabs: List<Feature> = all.filter { it.placement == Placement.Tab }.sortedWith(compareBy({ it.order }, { it.route }))
    val menu: List<Feature> = all.filter { it.placement == Placement.Menu }.sortedWith(compareBy({ it.order }, { it.route }))
    val header: SquadronHeader? = all.firstNotNullOfOrNull { it as? SquadronHeader }
    val start: String = tabs.firstOrNull()?.route ?: START_ROUTE

    init {
        val repeated = all.groupBy { it.route }.filterValues { it.size > 1 }.keys
        require(repeated.isEmpty()) { "two features share the route ${repeated.joinToString()}" }
        val withArguments = (tabs + menu).filter { argumentNames(it.route).isNotEmpty() }
        require(withArguments.isEmpty()) {
            "tab and menu routes take no arguments: ${withArguments.joinToString { it.route }}"
        }
    }

    fun placementOf(entry: NavBackStackEntry): Placement? =
        entry.destination.route?.let(byRoute::get)?.placement
}

internal class ShellNavigation(
    private val nav: NavHostController,
    private val layout: ShellLayout,
) : ShellNavigator {
    override fun open(route: String) {
        if (layout.byRoute[route]?.placement == Placement.Tab) openTab(route) else nav.navigate(route)
    }

    override fun back() {
        if (nav.previousBackStackEntry != null) nav.popBackStack()
    }

    /** Tabs keep one back stack each and restore it when chosen again. */
    fun openTab(route: String) {
        nav.navigate(route) {
            popUpTo(nav.graph.findStartDestination().id) { saveState = true }
            launchSingleTop = true
            restoreState = true
        }
    }
}

internal fun NavBackStackEntry?.routeArgs(feature: Feature): RouteArgs {
    val bundle = this?.arguments ?: return RouteArgs.None
    val values = argumentNames(feature.route).mapNotNull { name ->
        bundle.getString(name)?.let { name to it }
    }
    return RouteArgs(values.toMap())
}

/** A link that arrives while the app is open goes through the same navigation graph. */
@Composable
private fun LinksFromNewIntents(nav: NavHostController) {
    val activity = LocalActivity.current as? ComponentActivity ?: return
    DisposableEffect(activity, nav) {
        val listener = Consumer<Intent> { intent -> nav.handleDeepLink(intent) }
        activity.addOnNewIntentListener(listener)
        onDispose { activity.removeOnNewIntentListener(listener) }
    }
}

/** Tracks how far the screen has scrolled, so the app bar elevates only after 4 dp. */
internal class ScrollEdge(private val thresholdPx: Float) : NestedScrollConnection {
    private var offset by mutableFloatStateOf(0f)

    val scrolled: Boolean get() = offset > thresholdPx

    fun reset() {
        offset = 0f
    }

    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
        offset = (offset - consumed.y).coerceAtLeast(0f)
        return Offset.Zero
    }
}
