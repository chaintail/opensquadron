package com.opensquadron.app.feature.dapps

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.swap.SeparateSwap
import com.opensquadron.app.feature.swap.SeparateSwapNote
import com.opensquadron.app.feature.swap.SwapBank
import com.opensquadron.app.feature.swap.WebsiteSwapReview
import com.opensquadron.app.feature.swap.exact
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** No WebView, provider, real wallet, or network. Test native controls at large font scale. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w360dp-h760dp-xhdpi")
class BrowserSwapScreensTest {
    @get:Rule val compose = createComposeRule()

    private fun render(dark: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.3f)) {
                OsTheme(darkTheme = dark) {
                    Surface(Modifier.fillMaxSize()) { Page { content() } }
                }
            }
        }
    }

    private fun action(tag: String): SemanticsNodeInteraction {
        val button = compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed().assertHasClickAction()
        val node = button.fetchSemanticsNode()
        with(node.layoutInfo.density) {
            assertTrue(node.touchBoundsInRoot.height.toDp() >= 47.5.dp)
            assertTrue(node.touchBoundsInRoot.width.toDp() >= 47.5.dp)
        }
        return button
    }

    @Test fun vaultPathAndMinimumAreReadableBeforeQuoteAndNoSignatureActionExistsYet() {
        val f = SiteSwapFixture(SwapBank("all"))
        val (call, request) = runBlocking { f.offer() }
        render(dark = true) {
            WebsiteSwapReview(f.site.host, request, f.bank.workflow(),
                { f.visit.reject(call, BrowserIssue.Denied) }, { error("No editor") }, { error("No wallet") })
        }
        compose.onNodeWithText(f.site.host).assertIsDisplayed()
        compose.onNodeWithText(request.path, substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(request.order.buy.exact(request.minimum), substring = true)
            .performScrollTo().assertIsDisplayed()
        action("apps-check-swap")
        compose.onNodeWithTag("s08-create").assertDoesNotExist()
        action("apps-site-keys").performClick()
        compose.onNodeWithText("Website packet fingerprint").performScrollTo().assertIsDisplayed()
        action("apps-site-keys").performClick()
        action("apps-swap-decline").performClick()
        assertTrue("error" in f.last)
        assertEquals(0, f.bank.walletCalls)
        assertEquals(0, f.bank.requests)
    }

    @Test fun computeSettingsRequireDecliningAndOpeningASeparateEditor() {
        val f = SiteSwapFixture()
        val budget = TransactionInstruction("ComputeBudget111111111111111111111111111111", emptyList(),
            byteArrayOf(2, 64, 66, 15, 0))
        val (call, request) = runBlocking { f.offer(f.bank.packet(listOf(budget) + f.bank.quote.instructions())) }
        var opened = false
        render {
            WebsiteSwapReview(f.site.host, request, f.bank.workflow(), { error("Did not decline") }, {
                opened = f.visit.declineForSeparateSwap(call, request)
            }, { error("Cannot fulfill") })
        }
        compose.onNodeWithTag("apps-check-swap").assertDoesNotExist()
        compose.onNodeWithTag("s08-create").assertDoesNotExist()
        action("apps-separate").performClick()
        assertTrue(opened)
        assertFalse(f.visit.connected)
        assertTrue("error" in f.last)
        assertEquals(0, f.bank.requests)
    }

    @Test fun comparisonSurvivesReleaseOfTheWebsiteAndShowsTheOriginalFloor() {
        val f = SiteSwapFixture()
        val (call, request) = runBlocking { f.offer() }
        assertTrue(f.visit.declineForSeparateSwap(call, request))
        val comparison = SeparateSwap(f.site.host, request)
        render { SeparateSwapNote(comparison) }
        compose.onNodeWithText("New swap").assertIsDisplayed()
        compose.onNodeWithText("Disconnected from ${f.site.host}", substring = true).assertIsDisplayed()
        compose.onNodeWithText(request.order.buy.exact(request.minimum), substring = true)
            .performScrollTo().assertIsDisplayed()
    }

    @Test fun pendingMeansCheckSwapAndNeverApprovalOrExecution() {
        var viewed = false
        render {
            WebsiteOutcome(ProposalReceipt("7", BrowserFixtures.key(71), false, swap = true)) { viewed = true }
        }
        compose.onNodeWithText("Swap confirmation pending").assertIsDisplayed()
        compose.onNodeWithText("Proposal #7", substring = true).assertDoesNotExist()
        action("apps-outcome-action").assertTextContains("Check Swap").performClick()
        assertTrue(viewed)
    }
}
