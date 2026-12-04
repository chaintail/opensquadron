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
    fun buttonsAndIconButtonMeetTouchTargetAndHandleClicks() {
        var clicks = 0
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                Column(Modifier.padding(OsSpacing.lg)) {
                    OsButton(
                        label = "Approve 500 USDC",
                        onClick = { clicks++ },
                        tone = ButtonTone.Primary,
                        modifier = Modifier.testTag("btn-primary"),
                    )
                    OsButton(
                        label = "Cancel",
                        onClick = { clicks += 10 },
                        tone = ButtonTone.Secondary,
                        small = true,
                        modifier = Modifier.testTag("btn-small"),
                    )
                    OsButton(
                        label = "Reject",
                        onClick = { clicks += 100 },
                        tone = ButtonTone.Danger,
                        enabled = false,
                        modifier = Modifier.testTag("btn-disabled"),
                    )
                    OsIconButton(
                        glyph = Glyph.Close,
                        label = "Close",
                        onClick = { clicks += 1000 },
                        modifier = Modifier.testTag("btn-icon"),
                    )
                }
            }
        }

        compose.onNodeWithTag("btn-primary").assertTouchTargetAtLeast(48.dp).performClick()
        compose.onNodeWithTag("btn-small").assertTouchTargetAtLeast(48.dp).performClick()
        compose.onNodeWithTag("btn-disabled").assertIsNotEnabled()
        compose.onNodeWithTag("btn-icon").assertTouchTargetAtLeast(48.dp).performClick()
        assertEquals(1011, clicks)
    }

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

    @Test
    fun holdToConfirmSupportsAccessibilityLongClickAction() {
        var confirmed = 0
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                HoldToConfirm(
                    verb = HoldVerb.Execute,
                    objectName = "proposal 7",
                    onConfirm = { confirmed++ },
                    modifier = Modifier.testTag("hold-a11y"),
                )
            }
        }

        compose.onNodeWithTag("hold-a11y").performSemanticsAction(SemanticsActions.OnLongClick)
        compose.waitForIdle()
        assertEquals(1, confirmed)
    }

    @Test
    fun ackGateEnablesHoldOnlyAfterWarningChecked() {
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                AckGate(
                    verb = HoldVerb.Approve,
                    objectName = "proposal 9",
                    onConfirm = {},
                    testTag = "gate",
                )
            }
        }

        compose.onNodeWithTag("gate-hold").assertIsNotEnabled()
        compose.onNodeWithTag("gate-hold").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Hold to approve anyway"),
        )
        compose.onNodeWithTag("gate-ack").assertTouchTargetAtLeast(48.dp).performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("gate-hold").assertIsEnabled()
    }

    @Test
    fun nothingToSignShowsBothStopReasons() {
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    NothingToSign(NothingReason.Endpoints)
                    NothingToSign(NothingReason.ExecuteCheck)
                }
            }
        }

        compose.onNodeWithText("Endpoints disagree. Nothing to sign.").assertIsDisplayed()
        compose.onNodeWithText("Execute check failed. Nothing to sign.").assertIsDisplayed()
    }

    @Test
    fun moneyUsesTabularFiguresAndKeyUsesMonospace() {
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    Money(
                        value = "319.53",
                        rounding = Rounding.HalfEven,
                        modifier = Modifier.testTag("money"),
                    )
                    KeyText(
                        value = "5Fq2K9xP3mN7vR8wL4jT6yB1cD2eF3gH4iJ5kL6mWd8K",
                        modifier = Modifier.testTag("key"),
                    )
                }
            }
        }

        val moneyLayouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithTag("money").performSemanticsAction(SemanticsActions.GetTextLayoutResult) {
            it(moneyLayouts)
        }
        assertEquals(1, moneyLayouts.size)
        assertEquals("tnum", moneyLayouts.single().layoutInput.style.fontFeatureSettings)

        val keyLayouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText("5Fq2…Wd8K").performSemanticsAction(SemanticsActions.GetTextLayoutResult) {
            it(keyLayouts)
        }
        assertEquals(1, keyLayouts.size)
        assertEquals(FontFamily.Monospace, keyLayouts.single().layoutInput.style.fontFamily)
        compose.onNodeWithContentDescription("Copy").assertTouchTargetAtLeast(48.dp)
    }

    @Test
    fun filterChipTogglesAndMeetsTouchTarget() {
        var selected = false
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                FilterChip(
                    label = "Pending",
                    selected = selected,
                    onClick = { selected = !selected },
                    count = 4,
                    modifier = Modifier.testTag("chip"),
                )
            }
        }

        compose.onNodeWithTag("chip").assertTouchTargetAtLeast(48.dp).performClick()
        assertTrue(selected)
    }

    @Test
    fun explainOpensModalSheetWithDefinition() {
        compose.setContent {
            OsTheme(darkTheme = false, dynamicColor = false) {
                Explain(
                    term = "Time lock",
                    definition = "Wait period between approval and execution.",
                    modifier = Modifier.testTag("explain"),
                )
            }
        }

        compose.onNodeWithTag("explain").assertTouchTargetAtLeast(48.dp).performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Wait period between approval and execution.").assertIsDisplayed()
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
