package com.opensquadron.app.feature.devicecheck

import android.content.Intent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.Shell
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class DeviceCheckUiTest {
    @get:Rule val compose = createComposeRule()
    @Before fun unlock() { AppLock.Main.unlocked() }
    @After fun finish() { AppLock.Main.lockNow() }

    private fun frame(content: @Composable () -> Unit) {
        compose.setContent {
            OsTheme(dynamicColor = false) { Surface(Modifier.fillMaxSize()) { content() } }
        }
    }

    @Test fun debugMenuReachesTheUnsupportedDeviceStateWithoutALinkOrWallet() {
        val device = ShellRegistry.features.single { it.route == "devicecheck" }
        assertTrue(device.links.isEmpty())
        frame { Shell(ShellRegistry.features, "app.opensquadron.com") }
        compose.onNodeWithTag("shell-menu").performClick()
        compose.onNodeWithTag("shell-menu-devicecheck").performScrollTo().performClick()
        compose.onNodeWithTag("a1-phone").assertIsDisplayed()
        compose.onNodeWithTag("a1-review").assertDoesNotExist()
        compose.onNodeWithTag("a1-share").assertDoesNotExist()
    }

    @Test fun oneTapCannotConfirmAndAccessibleLongClickOnlyCallsTheReviewedAction() {
        val lab = Lab()
        val message = lab.review()
        var attempts = 0
        frame { Page { Review(message, 60_000, false, {}) { attempts++ } } }
        compose.onNodeWithText(message.message).assertIsDisplayed()
        val hold = compose.onNodeWithTag("a1-hold")
        hold.performScrollTo().performClick()
        compose.runOnIdle { assertEquals(0, attempts) }
        hold.performSemanticsAction(SemanticsActions.OnLongClick)
        compose.runOnIdle {
            assertEquals(1, attempts)
            assertEquals(0, lab.associations)
        }
    }

    @Test fun disabledPushCannotBeCalledDeliveredAndReportIntentContainsOnlyText() {
        val phone = PhoneStatus(Push.Off, Links.Unknown)
        frame { Page { EditObservation(Check.Push, phone, emptyMap(), { error("Unexpected evidence") }, {}) } }
        compose.onNodeWithTag("a1-record").assertIsNotEnabled()
        val summary = report(Eligibility.Ready, phone, null, emptyMap(), false)
        val output = exportIntent(summary)
        assertEquals(Intent.ACTION_SEND, output.action)
        assertEquals("text/plain", output.type)
        assertEquals(summary, output.getStringExtra(Intent.EXTRA_TEXT))
        assertEquals(setOf(Intent.EXTRA_TEXT), output.extras?.keySet())
        assertNull(output.data)
        assertNull(output.component)
    }
}
