package com.opensquadron.app.shell

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.MoneyDisplay
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import com.opensquadron.app.ui.kit.Tag
import com.opensquadron.app.ui.kit.TagId
import com.opensquadron.app.ui.kit.TagRow
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.AfterClass
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h915dp-xhdpi")
class ShellRenderTest {

    @get:Rule
    val compose = createComposeRule()

    @Test
    fun renderShellStartLight() = capture("shell-start-light") {
        OsTheme(dynamicColor = false) {
            Shell(features = emptyList(), webHost = "opensquadron.app")
        }
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderShellStartDark() = capture("shell-start-dark") {
        OsTheme(dynamicColor = false) {
            Shell(features = emptyList(), webHost = "opensquadron.app")
        }
    }

    @Test
    fun renderShellTabsLight() {
        shotDir.mkdirs()
        val out = File(shotDir, "shell-tabs-light.png")
        compose.setContent {
            OsTheme(dynamicColor = false) {
                Shell(features = shellTestFeatures(), webHost = "opensquadron.app")
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("shell-appbar").assertIsDisplayed()
        compose.onNodeWithTag("shell-tabbar").assertIsDisplayed()
        compose.onRoot().captureRoboImage(out.path)
        assertTrue(out.exists() && out.length() > 1000L)
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderShellTabsDark() = capture("shell-tabs-dark") {
        OsTheme(dynamicColor = false) {
            Shell(features = shellTestFeatures(), webHost = "opensquadron.app")
        }
    }

    @Test
    fun renderShellPushedLightAndNavigateBack() {
        shotDir.mkdirs()
        val out = File(shotDir, "shell-pushed-light.png")
        compose.setContent {
            OsTheme(dynamicColor = false) {
                Shell(features = shellTestFeatures(), webHost = "opensquadron.app")
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Review proposal 14").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("shell-backbar").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithTag("shell-tabbar").fetchSemanticsNodes().size)
        compose.onRoot().captureRoboImage(out.path)
        assertTrue(out.exists() && out.length() > 1000L)

        compose.onNodeWithTag("shell-back").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("shell-tabbar").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderShellPushedDark() {
        shotDir.mkdirs()
        val out = File(shotDir, "shell-pushed-dark.png")
        compose.setContent {
            OsTheme(dynamicColor = false) {
                Shell(features = shellTestFeatures(), webHost = "opensquadron.app")
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Review proposal 14").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("shell-backbar").assertIsDisplayed()
        compose.onRoot().captureRoboImage(out.path)
        assertTrue(out.exists() && out.length() > 1000L)
    }

    @Test
    fun shellTabAndMenuNavigationWork() {
        compose.setContent {
            OsTheme(dynamicColor = false) {
                Shell(features = shellTestFeatures(), webHost = "opensquadron.app")
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("shell-tab-proposals").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("proposals").assertIsDisplayed()

        compose.onNodeWithTag("shell-menu").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("shell-menu-settings").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("shell-backbar").assertIsDisplayed()
        compose.onNodeWithTag("settings").assertIsDisplayed()
    }

    private fun capture(name: String, content: @Composable () -> Unit) {
        shotDir.mkdirs()
        val out = File(shotDir, "$name.png")
        compose.setContent(content)
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(out.path)
        assertTrue(out.exists() && out.length() > 1000L, "Expected non-empty render at ${out.absolutePath}")
    }

    companion object {
        private val shotDir = File("build/roborazzi")
        private var previousRecord: String? = null
        private var previousVerify: String? = null

        @JvmStatic
        @BeforeClass
        fun enableRecording() {
            previousRecord = System.getProperty("roborazzi.test.record")
            previousVerify = System.getProperty("roborazzi.test.verify")
            System.setProperty("roborazzi.test.record", "true")
            System.setProperty("roborazzi.test.verify", "false")
        }

        @JvmStatic
        @AfterClass
        fun restoreRecording() {
            if (previousRecord == null) System.clearProperty("roborazzi.test.record")
            else System.setProperty("roborazzi.test.record", previousRecord!!)
            if (previousVerify == null) System.clearProperty("roborazzi.test.verify")
            else System.setProperty("roborazzi.test.verify", previousVerify!!)
        }
    }
}

private fun shellTestFeatures(): List<Feature> = listOf(
    object : Feature {
        override val route = "overview"
        override val title = "Overview"
        override val placement = Placement.Tab
        override val order = 0
        override val screenId = "overview"
        override val glyph: ImageVector = Icons.Filled.Home

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(
                Modifier.fillMaxSize().padding(OsSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(OsSpacing.lg),
            ) {
                Text(
                    text = "Treasury",
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                MoneyDisplay(value = "128450.75", rounding = Rounding.HalfEven)
                OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                    Column(
                        Modifier.padding(OsSpacing.lg),
                        verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
                    ) {
                        Text("Transfer 2,500 USDC to Operations", style = MaterialTheme.typography.titleMedium)
                        TagRow {
                            Tag(TagId.SimulatedAsVault)
                            Tag(TagId.OnChain)
                        }
                        OsButton(
                            label = "Review proposal 14",
                            onClick = { nav.open("proposal/14") },
                            tone = ButtonTone.Primary,
                        )
                    }
                }
            }
        }
    },
    object : Feature {
        override val route = "proposals"
        override val title = "Proposals"
        override val placement = Placement.Tab
        override val order = 1
        override val screenId = "proposals"
        override val glyph: ImageVector = Icons.Filled.CheckCircle

        @Composable
        override fun badge(): Int = 3

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(Modifier.fillMaxSize().padding(OsSpacing.lg)) {
                Text("Three proposals await approval.", style = MaterialTheme.typography.bodyLarge)
            }
        }
    },
    object : Feature {
        override val route = "assets"
        override val title = "Assets"
        override val placement = Placement.Tab
        override val order = 2
        override val screenId = "assets"
        override val glyph: ImageVector = Icons.Filled.Star

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(Modifier.fillMaxSize().padding(OsSpacing.lg)) {
                Text("Vault balances", style = MaterialTheme.typography.bodyLarge)
            }
        }
    },
    object : Feature {
        override val route = "alerts"
        override val title = "Alerts"
        override val placement = Placement.Tab
        override val order = 3
        override val screenId = "alerts"
        override val glyph: ImageVector = Icons.Filled.Notifications

        @Composable
        override fun badge(): Int = 120

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(Modifier.fillMaxSize().padding(OsSpacing.lg)) {
                Text("Recent signing activity", style = MaterialTheme.typography.bodyLarge)
            }
        }
    },
    object : Feature {
        override val route = "settings"
        override val title = "Settings"
        override val placement = Placement.Menu
        override val order = 0
        override val screenId = "settings"
        override val glyph: ImageVector = Icons.Filled.Settings

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(Modifier.fillMaxSize().padding(OsSpacing.lg)) {
                Text("RPC endpoints and device lock", style = MaterialTheme.typography.bodyLarge)
            }
        }
    },
    object : Feature {
        override val route = "proposal/{index}"
        override val title = "Proposal 14"
        override val placement = Placement.Pushed
        override val screenId = "proposal"

        @Composable
        override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            Column(
                Modifier.fillMaxSize().padding(OsSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
            ) {
                Text("Transfer 2,500 USDC to Operations", style = MaterialTheme.typography.headlineSmall)
                TagRow {
                    Tag(TagId.SimulatedAsVault)
                    Tag(TagId.ExecuteCheckPassed)
                }
                Text(
                    text = "Decoded on device from two independent RPC endpoints and compared byte for byte.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    },
)
