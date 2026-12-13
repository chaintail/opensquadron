package com.opensquadron.app.feature.members

import android.os.SystemClock
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.feature.create.CreationDraft
import com.opensquadron.app.feature.create.CreationForm
import com.opensquadron.app.feature.health.HealthBody
import com.opensquadron.app.feature.limits.LimitDraft
import com.opensquadron.app.feature.limits.LimitForm
import com.opensquadron.app.feature.limits.LimitsBody
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.AfterClass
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
class GovernanceScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = GovernanceFixture()
    private val routes = mutableListOf<String>()
    private val nav = object : ShellNavigator {
        override fun open(route: String) { routes += route }
        override fun back() = Unit
    }

    private fun render(dark: Boolean = false, scale: Float = 1f, body: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { Page { body() } } }
            }
        }
    }

    private fun reachable(tag: String) {
        val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
        val bounds = compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        assertTrue(bounds.left >= root.left && bounds.right <= root.right)
        assertTrue(bounds.width > 0 && bounds.height > 0)
    }

    @Test fun limitFormResetsCapAndRequiresTokenVerification() {
        render(scale = 1.3f) {
            var form by remember { mutableStateOf(LimitDraft(amount = "1.005")) }
            LimitForm(f.snapshot, form, LimitPrecision.Sol.takeIf { form.mint == NATIVE },
                { if (it != null) form = it }, {}, {})
        }
        compose.onNodeWithTag("s26-asset-USDC").performScrollTo().performClick()
        compose.onNodeWithTag("s26-cap").assertDoesNotExist()
        compose.onNodeWithTag("s26-review").assertIsNotEnabled()
        reachable("s26-verify")
        reachable("s26-recipients")
    }

    @Test fun pendingReceiptSurvivesStoreReopeningAndRejectsOverwrite() {
        val app = RuntimeEnvironment.getApplication()
        val store = DeviceGovernanceJournal(app)
        val review = runBlocking { f.workflow().preview(f.config()) }
        val pending = GovernanceAttempt.new(review, f.hash.slot)
        store.replace(pending.key, null, pending)
        val reopened = DeviceGovernanceJournal(app)
        assertEquals(pending, reopened.load(pending.key))
        assertNull(reopened.load(JournalKey.Creation(f.actor.value)))
        assertFails { reopened.replace(pending.key, null, pending) }
        reopened.replace(pending.key, pending, null)
        assertNull(store.load(pending.key))
    }
    private fun capture(name: String) {
        val file = File("build/roborazzi/governance", "$name.png")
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
