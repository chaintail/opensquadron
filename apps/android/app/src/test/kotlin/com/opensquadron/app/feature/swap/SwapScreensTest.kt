package com.opensquadron.app.feature.swap

import android.os.SystemClock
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
import androidx.compose.ui.unit.Density
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class SwapScreensTest {
    @get:Rule val compose = createComposeRule()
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

    @Test fun partialBalancesAreVisibleAndMaximumUsesExactDigits() {
        assertTrue(SwapFeature in ShellRegistry.features)
        val f = SwapBank()
        val balances = SwapBalances(listOf(f.base.holding, f.native), f.base.hash.slot, true, true)
        var fields = SwapFields().withBalances(balances, 0)
        render(scale = 1.3f) { SwapForm(f.scope, balances, fields, {}, {}, {}) { fields = it } }
        compose.onNodeWithTag("s08-quick-100").performScrollTo().performClick()
        assertEquals("9007199254.740993", fields.amount)
        compose.onNodeWithText("Some balances", substring = true).performScrollTo().assertIsDisplayed()
        assertEquals(0, f.walletCalls)
    }

    @Test fun watchOnlyQuoteCannotEnterWalletReview() {
        val f = SwapBank()
        val quote = f.quote.copy(requestedAt = SystemClock.elapsedRealtime())
        render(dark = true) { QuotePage(quote, null, false, nav, {}, {}) { error("no review") } }
        compose.onNodeWithTag("s08-minimum").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s08-preview").assertDoesNotExist()
        compose.onNodeWithText("Connect wallet").performScrollTo().performClick()
        assertEquals(1, routes.size)
    }

    @Test fun reviewShowsTheMinAndRequiresAnExplicitHold() {
        val f = SwapBank()
        f.base.now = SystemClock.elapsedRealtime()
        val review = runBlocking { f.workflow().preview(f.quote.copy(requestedAt = f.base.now), f.base.hash.slot) }
        render(dark = true, scale = 1.3f) { SwapReviewPage(review, null, {}, {}) { error("hold required") } }
        compose.onNodeWithTag("s08-minimum").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s08-details").performScrollTo().performClick()
        compose.onNodeWithText("Vault message SHA-256").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s08-create").performScrollTo().assertIsDisplayed()
        assertEquals(0, f.walletCalls)
    }

    @Test fun confirmedProposalHasAReviewLink() {
        val f = SwapBank()
        val result = runBlocking { f.workflow().submit(f.preview()) } as SwapResult.Created
        render { SwapOutcome(result, nav, { true }, {}) {} }
        compose.onNodeWithText("View proposal").performScrollTo().performClick()
        assertTrue(routes.single().contains(f.p.index))
        assertEquals(1, f.sent)
    }
}
