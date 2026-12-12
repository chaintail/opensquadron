package com.opensquadron.app.feature.positions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import com.opensquadron.app.feature.risk.RiskCards
import com.opensquadron.app.feature.risk.RiskFeature
import com.opensquadron.app.feature.risk.reportInput
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.multisig
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class PortfolioScreensTest {
    @get:Rule val compose = createComposeRule()

    private fun render(dark: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.3f)) {
                OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { Page { content() } } }
            }
        }
    }

    @Test fun exposureScenarioAndRunwayAreReadableWithLargeText() {
        assertTrue(RiskFeature in ShellRegistry.features)
        render { RiskCards(reportInput, 100_000, 100_000) }
        compose.onNodeWithTag("s21-spend").performScrollTo().performTextReplacement("125")
        compose.onNodeWithText("2 months").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Market down 20%").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Show price changes").performScrollTo().performClick()
        compose.onNodeWithText("−20.00%").performScrollTo().assertIsDisplayed()
    }

    @Test fun darkPositionShowsExactBaseSizeAndFeeEvidenceSeparately() {
        assertTrue(PositionsFeature in ShellRegistry.features)
        val view = projectPositions(multisig, listOf(positionInput))
        render(dark = true) { PositionCards(view, 100_000) }
        compose.onNodeWithText("2.135 SOL").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s19-coverage").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s19-details").performScrollTo().performClick()
        compose.onNodeWithText("Estimated close fee").performScrollTo().assertIsDisplayed()
    }

    @Test fun absentPositionsDoNotDisplayMadeUpTotals() {
        render { PositionCards(emptyList(), 100_000) }
        compose.onNodeWithText("No positions reported").assertIsDisplayed()
        compose.onNodeWithText("Margin equity").assertDoesNotExist()
    }
}
