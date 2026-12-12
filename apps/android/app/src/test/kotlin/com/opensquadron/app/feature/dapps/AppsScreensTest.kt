package com.opensquadron.app.feature.dapps

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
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

/** Native chrome and consent only. No WebView is loaded, and no website is contacted. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class AppsScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = BrowserFixtures

    @Test fun fixtureVaultSelectionAndLauncherOnlyOpenValidSites() {
        val opened = mutableListOf<Pair<String, Int>>()
        lateinit var palette: ColorScheme
        compose.setContent {
            var selected by remember { mutableStateOf(f.vault) }
            OsTheme(darkTheme = false, dynamicColor = false) {
                palette = MaterialTheme.colorScheme
                Surface(Modifier.fillMaxSize()) {
                    AppsLauncher(f.squad, selected, f.creator, null, { selected = it }, {}, {}, {}) { site, vault ->
                        opened.add(site.url to vault.index)
                    }
                }
            }
        }
        checkContrast(palette)
        compose.onNodeWithText("Can propose").assertIsDisplayed()
        compose.onNodeWithTag("apps-vault-switch").target()
        compose.onNodeWithTag("apps-site-jup.ag").target()
        capture("launcher")
        compose.onNodeWithTag("apps-vault-switch").performClick()
        compose.onNodeWithTag("apps-pick-1").target().performClick()
        compose.onNodeWithText("Vault 1").assertIsDisplayed()
        compose.onNodeWithTag("apps-site-jup.ag").performScrollTo().performClick()
        compose.onNodeWithTag("apps-url").performScrollTo().performTextReplacement("file:///sdcard")
        compose.onNodeWithTag("apps-open").performScrollTo().target().performClick()
        compose.onNodeWithText(BrowserIssue.Website.description).assertExists()
        compose.onNodeWithTag("apps-url").performTextReplacement("https://www.orca.so/pools")
        compose.onNodeWithTag("apps-open").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(listOf("https://jup.ag" to 1, "https://www.orca.so/pools" to 1), opened)
        }
    }

    @Test fun missingVaultDisablesLaunchAndOffersRecovery() {
        var settings = false
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    AppsLauncher(null, null, null, BrowserIssue.Verification, {}, { settings = true }, {}, {}) { _, _ ->
                        error("Cannot open an unverified vault")
                    }
                }
            }
        }
        compose.onNodeWithTag("apps-site-jup.ag").assertIsNotEnabled()
        compose.onNodeWithTag("apps-open").assertIsNotEnabled()
        compose.onNodeWithText("Check RPC settings").target().performClick()
        compose.runOnIdle { assertTrue(settings) }
    }

    @Test fun darkConsentNamesExactHostAndNeverShowsConnectedMember() {
        val app = BrowserFixtures.Visit()
        app.request()
        val call = requireNotNull(app.visit.pending)
        lateinit var palette: ColorScheme
        compose.setContent {
            OsTheme(darkTheme = true, dynamicColor = false) {
                palette = MaterialTheme.colorScheme
                Surface(Modifier.fillMaxSize()) {
                    Column(Modifier.padding(OsSpacing.lg)) {
                        ConsentPanel(app.visit, { app.visit.reject(call, BrowserIssue.Denied) }, { app.visit.consent(call) })
                    }
                }
            }
        }
        checkContrast(palette)
        compose.onNodeWithText(f.site.host).assertIsDisplayed()
        compose.onNodeWithText(f.creator.value, substring = true).assertDoesNotExist()
        compose.onNodeWithTag("apps-consent").target()
        compose.onNodeWithTag("apps-decline").target()
        capture("consent")
        compose.onNodeWithTag("apps-consent").performClick()
        compose.runOnIdle { assertTrue(app.visit.connected) }
    }

    @Test fun chromeKeepsLongHostAndExitControlsOutsideTheDocument() {
        val host = "exchange.subdomain.with-a-long-name.jup.ag"
        val app = BrowserFixtures.Visit(address = requireNotNull(BrowserAddress.parse("https://$host/")))
        app.grant()
        compose.setContent {
            OsTheme {
                Column { BrowserBar(app.visit, {}, {}, {}, app.visit::close) }
            }
        }
        compose.onNodeWithTag("apps-host").assertTextEquals(host).assertIsDisplayed()
        compose.onNodeWithContentDescription("End visit").target()
        compose.onNodeWithContentDescription("Reload page").target()
        compose.onNodeWithTag("apps-disconnect").target().performClick()
        compose.runOnIdle { assertTrue(!app.visit.connected) }
    }

    private fun SemanticsNodeInteraction.target(): SemanticsNodeInteraction {
        val node = fetchSemanticsNode()
        val bounds = node.touchBoundsInRoot
        with(node.layoutInfo.density) {
            assertTrue(bounds.width.toDp() >= 47.5.dp && bounds.height.toDp() >= 47.5.dp, "Touch area $bounds")
        }
        return this
    }

    private fun checkContrast(colors: ColorScheme) {
        listOf(
            colors.onSurface to colors.surface,
            colors.onSurfaceVariant to colors.surfaceContainerLow,
            colors.primary to colors.surfaceContainerLow,
            colors.onPrimary to colors.primary,
            colors.onPrimaryContainer to colors.primaryContainer,
        ).forEach { (ink, fill) ->
            val a = ink.luminance()
            val b = fill.luminance()
            assertTrue((maxOf(a, b) + 0.05) / (minOf(a, b) + 0.05) >= 4.5)
        }
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/dapps", "$name.png")
        file.parentFile.mkdirs()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(file.path)
        assertTrue(file.length() > 1_000)
    }

    companion object {
        private var recording: String? = null
        private var verifying: String? = null
        @JvmStatic @BeforeClass fun enableRecording() {
            recording = System.setProperty("roborazzi.test.record", "true")
            verifying = System.setProperty("roborazzi.test.verify", "false")
        }
        @JvmStatic @AfterClass fun restore() {
            if (recording == null) System.clearProperty("roborazzi.test.record")
            else System.setProperty("roborazzi.test.record", recording!!)
            if (verifying == null) System.clearProperty("roborazzi.test.verify")
            else System.setProperty("roborazzi.test.verify", verifying!!)
        }
    }
}
