package com.opensquadron.app.ui.kit

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class KitComponentsTest {

    @get:Rule
    val compose = createComposeRule()

    @Test
    fun holdToConfirmRejectsTapAndShortRelease() {
        var confirmed = 0
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                HoldToConfirm(
                    verb = HoldVerb.Approve,
                    objectName = "proposal 3",
                    onConfirm = { confirmed++ },
                    modifier = Modifier.testTag("hold"),
                )
            }
        }

        compose.onNodeWithTag("hold").assertTouchTargetAtLeast(48.dp).performClick()
        compose.waitForIdle()
        assertEquals(0, confirmed)

        compose.mainClock.autoAdvance = false
        compose.onNodeWithTag("hold").performTouchInput { down(center) }
        repeat(20) { compose.mainClock.advanceTimeByFrame() }
        compose.onNodeWithTag("hold").performTouchInput { up() }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        assertEquals(0, confirmed)
        compose.onNodeWithTag("hold").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Hold to approve"),
        )
    }

    @Test
    fun holdToConfirmFiresOnceAfterFullHoldDuration() {
        var confirmed = 0
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                HoldToConfirm(
                    verb = HoldVerb.Approve,
                    objectName = "proposal 3",
                    onConfirm = { confirmed++ },
                    modifier = Modifier.testTag("hold"),
                )
            }
        }

        compose.mainClock.autoAdvance = false
        compose.onNodeWithTag("hold").performTouchInput { down(center) }
        repeat(85) { compose.mainClock.advanceTimeByFrame() }
        compose.onNodeWithTag("hold").performTouchInput { up() }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()

        assertEquals(1, confirmed)
        compose.onNodeWithTag("hold").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Opening wallet"),
        )
    }

    private fun SemanticsNodeInteraction.assertTouchTargetAtLeast(minDp: Dp): SemanticsNodeInteraction {
        val node = fetchSemanticsNode()
        val bounds = node.touchBoundsInRoot
        val density = node.layoutInfo.density
        val widthDp = with(density) { bounds.width.toDp() }
        val heightDp = with(density) { bounds.height.toDp() }
        assertTrue(widthDp >= minDp - 0.5.dp, "Expected touch width >= $minDp, was $widthDp")
        assertTrue(heightDp >= minDp - 0.5.dp, "Expected touch height >= $minDp, was $heightDp")
        return this
    }
}
