package com.opensquadron.app.auth

import android.app.KeyguardManager
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import com.opensquadron.app.shell.ShellActivity
import kotlin.test.assertEquals
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ShellActivityLockTest {

    @get:Rule
    val compose = createAndroidComposeRule<ShellActivity>()

    @Before
    fun reset() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app.getSystemService(KeyguardManager::class.java)).setIsDeviceSecure(false)
    }

    @After
    fun tearDown() {
        AppLock.Main.lockNow()
    }

    @Test
    fun shellActivityWrapsShellInAppLockGate() {
        compose.waitForIdle()
        // Without a screen lock, AppLockGate transitions to NoScreenLock and exposes Shell.
        compose.onNodeWithTag("shell-start").assertIsDisplayed()

        // Triggering AppLock.Main.lockNow() covers Shell with the lock screen.
        compose.runOnIdle { AppLock.Main.lockNow() }
        compose.waitForIdle()
        compose.onNodeWithTag("app-lock").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithTag("shell-start").fetchSemanticsNodes().size)
    }
}
