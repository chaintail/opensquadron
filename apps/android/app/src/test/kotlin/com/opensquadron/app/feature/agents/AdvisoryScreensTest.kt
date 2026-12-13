package com.opensquadron.app.feature.agents

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.feature.intel.*
import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.feature.proposals.ReviewContent
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.detailPanels
import com.opensquadron.app.shell.theme.OsTheme
import java.io.File
import kotlin.test.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import opensquadron.chaincore.model.DetailPanelInput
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
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class AdvisoryScreensTest {
    @get:Rule val compose = createComposeRule()

    @Test fun warningPreventsContinuingUntilReadAndRefreshResetsIt() {
        val f = CheckFixtures
        val controller = IntelController(f.stop)
        assertTrue(detailPanels<DetailPanelInput>().map { it.id }.containsAll(listOf("intel", "why")))
        var selected = false
        compose.setContent {
            OsTheme(darkTheme = false) {
                Surface(Modifier.fillMaxSize()) {
                    ReviewContent(f.review, ProposalFixtures.voter, f.now, false, {}, {}, { selected = true }, controller)
                }
            }
        }
        compose.onNodeWithTag("review-Approve").assertIsNotEnabled()
        compose.onNodeWithText("I read the warning above").performClick()
        compose.onNodeWithTag("review-Approve").assertIsEnabled()
        compose.onNodeWithText("Approve anyway").assertIsDisplayed()
        capture("acknowledged")
        compose.runOnIdle { controller.refresh() }
        compose.onNodeWithTag("review-Approve").assertIsNotEnabled()
        assertFalse(selected)
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/advisory", "$name.png")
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
