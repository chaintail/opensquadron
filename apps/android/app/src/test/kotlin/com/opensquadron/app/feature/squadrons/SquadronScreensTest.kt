package com.opensquadron.app.feature.squadrons

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.connect.WalletChoices
import com.opensquadron.app.feature.seeker.SeekerHelp
import com.opensquadron.app.feature.seeker.SeekerSetup
import com.opensquadron.app.feature.notifications.AlertEvent
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.settings.EndpointPanel
import com.opensquadron.app.feature.settings.ProbeResult
import com.opensquadron.app.shell.Shell
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.WalletApp
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.After
import org.junit.AfterClass
import org.junit.Before
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class SquadronScreensTest {
    @get:Rule val compose = createComposeRule()

    private val app get() = RuntimeEnvironment.getApplication()
    private val identity = SquadronIdentity(multisig, 1, listOf(member), 600, null, 381245117)

    @Before
    fun setUp() {
        AppLock.Main.unlocked()
        SquadronDirectory(app).preferences.edit().clear().commit()
    }

    @After
    fun finish() {
        AppLock.Main.lockNow()
    }

    @Test
    fun preventsOpenOnMismatchAndStartsFreshReadOnRetry() {
        var reads = 0
        var selected: SquadronIdentity? = null
        compose.setContent {
            Frame {
                SquadronPreview(multisig, null, false, verify = {
                    if (reads++ == 0) IdentityRead.Mismatch else IdentityRead.Verified(identity)
                }, endpointsKey = endpoints, onSettings = {}, onClose = {}, onOpen = { selected = it })
            }
        }
        compose.onNodeWithText(STOP).assertIsDisplayed()
        compose.onNodeWithTag("s03-preview-add").assertDoesNotExist()
        capture("s03-390-mismatch")
        compose.onNodeWithText("Try again").performClick()
        compose.onNodeWithTag("s03-preview-add").performScrollTo().performClick()
        assertEquals(identity, selected)
        assertEquals(2, reads)
    }

    @Test
    @Config(qualifiers = "w1280dp-h900dp-xhdpi")
    fun editRequiresSuccessfulProbeOfTheExactCurrentDraft() {
        var saved: ProbeResult? = null
        compose.setContent {
            Frame {
                Page {
                    EndpointPanel(endpoints, { saved = it }) { ProbeResult(it, listOf(5, 8), slot = 200) }
                }
            }
        }
        compose.onNodeWithTag("s02-rpc-1").performClick()
        val field = compose.onNodeWithTag("s02-edit-url-1")
        field.performTextInput("https://one.beta.example")
        compose.onNodeWithTag("s02-rpc-test").assertIsNotEnabled()
        field.performTextReplacement("https://foo.one.example")
        compose.onNodeWithTag("s02-rpc-test").performClick()
        val save = compose.onNodeWithTag("s02-edit-save")
        save.assertIsEnabled()
        compose.onNodeWithText("New · foo.one.example · 5 ms").assertIsDisplayed()
        capture("s02-1280-tested")
        field.performTextReplacement("https://foo.one.example/another")
        save.assertIsNotEnabled()
        assertNull(saved)
        compose.onNodeWithTag("s02-rpc-test").performClick()
        save.performClick()
        assertEquals("https://foo.one.example/another", assertNotNull(saved).tested.primary)
    }

    @Test
    fun archiveClearsSelectionAndChangedProvidersInvalidatePreview() {
        val store = SquadronDirectory(app)
        assertFalse(store.open(identity, endpoints))
        assertTrue(store.open(identity, store.endpoints()))
        assertTrue(store.open(identity, store.endpoints()))
        store.rename(multisig, "Family")
        val recovered = SquadronDirectory(app).session()
        assertEquals(multisig, recovered.active)
        assertEquals("Family", recovered.saved.single().title)
        store.archive(multisig, true)
        assertNull(store.session().active)
        assertTrue(store.session().saved.single().archived)
        store.archive(multisig, false)
        assertNull(store.session().active)
        assertFalse(store.session().saved.single().archived)
    }

    private fun renderShell() {
        compose.setContent {
            Frame { Shell(ShellRegistry.features, "opensquadron.app") }
        }
    }

    @Composable
    private fun Frame(content: @Composable () -> Unit) {
        OsTheme(dynamicColor = false) {
            Surface(Modifier.fillMaxSize()) { content() }
        }
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/access", "$name.png")
        file.parentFile.mkdirs()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(file.path)
        assertTrue(file.length() > 1000L)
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
