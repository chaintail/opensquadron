package com.opensquadron.app.auth

import android.app.KeyguardManager
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.opensquadron.app.shell.ShellActivity
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import kotlin.test.assertEquals
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AppLockGateTest {

    @get:Rule
    val compose = createComposeRule()

    @Before
    fun resetLock() {
        AppLock.Main.lockNow()
    }

    @After
    fun cleanupLock() {
        AppLock.Main.lockNow()
    }

    @Test
    fun lockedGateCoversContentUntilUnlockConfirms() {
        val lock = AppLock()
        var nextResult: PresenceResult = PresenceResult.Cancelled
        var attempts = 0
        val presence = PresenceCheck { _, _ ->
            attempts++
            nextResult
        }

        compose.setContent {
            OsTheme {
                AppLockGate(lock = lock, presenceCheck = presence) {
                    Text("Vaults", modifier = Modifier.testTag("protected-content"))
                }
            }
        }
        compose.waitForIdle()

        // First prompt on resume was cancelled: lock screen stays visible and hides content semantics.
        assertEquals(1, attempts)
        compose.onNodeWithTag("app-lock").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithTag("protected-content").fetchSemanticsNodes().size)

        // Failed check displays error and stays locked.
        nextResult = PresenceResult.Failed("Fingerprint sensor unavailable")
        compose.onNodeWithTag("app-lock-unlock").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Fingerprint sensor unavailable").assertIsDisplayed()
        compose.onNodeWithTag("app-lock").assertIsDisplayed()

        // Confirmed check unlocks and exposes content.
        nextResult = PresenceResult.Confirmed
        compose.onNodeWithTag("app-lock-unlock").performClick()
        compose.waitForIdle()
        assertEquals(0, compose.onAllNodesWithTag("app-lock").fetchSemanticsNodes().size)
        compose.onNodeWithTag("protected-content").assertIsDisplayed()
    }

}
