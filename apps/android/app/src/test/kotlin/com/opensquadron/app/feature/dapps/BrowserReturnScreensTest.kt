package com.opensquadron.app.feature.dapps

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import org.junit.runners.model.Statement
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The launcher, native panels and paired receipt reader run as shipped. Re-entering the
 * launcher models Back. The test never creates a WebView or opens a real wallet. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class BrowserReturnScreensTest {
    private val systemText = TestRule { next, _ -> object : Statement() {
        override fun evaluate() {
            val previous = RuntimeEnvironment.getFontScale()
            RuntimeEnvironment.setFontScale(1.3f)
            try { next.evaluate() } finally { RuntimeEnvironment.setFontScale(previous) }
        }
    } }
    private val compose = createComposeRule()
    @get:Rule val ui: TestRule = RuleChain.outerRule(systemText).around(compose)
    private var inApps by mutableStateOf(true)
    private var history = 0
    private val checks = mutableListOf<ResultChoice>()
    private val routes = mutableListOf<ResultRoute>()

    private fun mount(
        scope: SquadronSnapshot,
        vault: BrowserVault,
        member: Address,
        memory: RecentResults,
        journal: SavedResult? = null,
        resolve: suspend (ResultChoice) -> ResultRoute,
    ) {
        compose.setContent {
            if (inApps) OsTheme {
                var recent by remember { mutableStateOf(memory.visible()) }
                var saved by remember { mutableStateOf(journal) }
                var unavailable by remember { mutableStateOf(false) }
                Surface(Modifier.fillMaxSize()) {
                    AppsLauncher(scope, vault, member, null, {}, {}, {}, {}, outcomes = {
                        NativeResults(recent, saved, unavailable, { choice ->
                            checks.add(choice)
                            try {
                                routes.add(runBlocking { resolve(choice) })
                                inApps = false
                            } catch (_: Exception) {
                                unavailable = true
                            }
                        }, { choice ->
                            choice.recent?.let { memory.hide(it) }
                            recent = null
                            saved = null
                        }) { history++ }
                    }) { _, _ -> error("No website should open") }
                }
            }
        }
        compose.waitForIdle()
        assertTrue(checks.isEmpty())
        assertTrue(routes.isEmpty())
    }

    private fun action(tag: String) {
        val target = compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed().assertHasClickAction()
        val node = target.fetchSemanticsNode()
        with(node.layoutInfo.density) {
            assertTrue(node.touchBoundsInRoot.width.toDp() >= 47.5.dp, tag)
            assertTrue(node.touchBoundsInRoot.height.toDp() >= 47.5.dp, tag)
        }
        target.performClick()
        compose.waitForIdle()
    }

    private fun visible(text: String) {
        val node = compose.onNodeWithText(text, useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        compose.waitForIdle()
        val layouts = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        val actual = node.fetchSemanticsNode()
        val base = actual.positionInRoot
        val clip = actual.boundsInRoot
        assertTrue(actual.layoutInfo.density.fontScale >= 1.3f)
        assertEquals(text, layout.layoutInput.text.text)
        assertEquals(text.length, layout.getLineEnd(layout.lineCount - 1))
        repeat(layout.lineCount) { i ->
            assertFalse(layout.isLineEllipsized(i), text)
            val last = layout.getBoundingBox(layout.getLineEnd(i, visibleEnd = true) - 1)
            val left = minOf(last.left, layout.getLineLeft(i))
            val right = maxOf(last.right, layout.getLineRight(i))
            val top = minOf(last.top, layout.getLineTop(i))
            val bottom = maxOf(last.bottom, layout.getLineBottom(i))
            val excess = maxOf(-left, -top, right - layout.size.width, bottom - layout.size.height,
                clip.left - base.x - left, clip.top - base.y - top,
                base.x + right - clip.right, base.y + bottom - clip.bottom)
            assertTrue(right > left && bottom > top && excess <= 1f, "$text line $i overflow $excess")
        }
    }

    @Test @Config(qualifiers = "w320dp-h690dp-xhdpi")
    fun compactConfirmedPaymentReturnsFromTheExactRouteAndHidesWithoutRefreshingAnyGrant() {
        val data = SitePayments.web()
        val entry = runBlocking { data.completePayment() }
        val p = data.bank.p
        data.visit.close()
        mount(data.snapshot, data.vault, data.bank.scope.creator, data.visit.results) { data.follow(it) }
        visible("Payment proposal #${p.index}")
        visible("The site may show an error even though your proposal was created. Creating it didn’t move funds. Check its status before trying again.")
        visible("View proposal")
        for (detail in listOf(data.site.host, p.creator, p.recipient, entry.result.proof.digest)) {
            compose.onNodeWithText(detail, substring = true).assertDoesNotExist()
        }
        action("apps-recent-check")
        assertEquals(ResultRoute.Open("proposal/${p.multisig}/${p.index}"), routes.single())
        compose.runOnIdle { inApps = true }
        visible("Payment proposal #${p.index}")
        visible("Hide")
        action("apps-recent-hide")
        compose.onNodeWithTag("apps-recent").assertDoesNotExist()
        assertNull(data.visit.results.visible())
        assertFalse(data.visit.connected)
        assertEquals(1, checks.size)
        assertEquals(1, data.bank.walletCalls)
        assertEquals(1, data.bank.sent)
    }

    @Test fun confirmedSwapReturnsToItsOwnProposalWithoutRequestingAnotherQuote() {
        val data = SiteSwapFixture()
        val bank = data.bank
        runBlocking { data.completeSwap() }
        data.visit.close()
        val scope = SitePaymentFixture(bank.base).snapshot
        val member = bank.base.scope.creator
        val quotes = bank.requests
        mount(scope, bank.vault, member, data.visit.results) {
            ResultReader(bank.base, bank).check(it, data.visit.results, bank.vault, member, scope, bank) { true }
        }
        visible("Swap proposal #${bank.p.index}")
        visible("View proposal")
        action("apps-recent-check")
        assertEquals(ResultRoute.Open("proposal/${bank.p.multisig}/${bank.p.index}"), routes.single())
        assertEquals(quotes, bank.requests)
        assertFalse(data.visit.connected)
        assertEquals(1, bank.sent)
    }

    @Test @Config(qualifiers = "w320dp-h690dp-xhdpi")
    fun pendingSwapOffersOnlyOneStatusActionWithoutAnIndex() {
        val data = SiteSwapFixture()
        val bank = data.bank
        runBlocking { data.completeSwap(pending = true) }
        data.visit.close()
        val member = bank.base.scope.creator
        val scope = SitePaymentFixture(bank.base).snapshot
        val reader = ResultReader(bank.base, bank)
        val saved = runBlocking { assertNotNull(reader.saved(bank.vault, member)) }
        mount(scope, bank.vault, member, data.visit.results, saved) {
            reader.check(it, data.visit.results, bank.vault, member, scope, bank) { true }
        }
        visible("Swap confirmation pending")
        visible("The site may show an error. Check Swap before trying again.")
        visible("Check Swap")
        compose.onNodeWithTag("apps-saved").assertDoesNotExist()
        compose.onNodeWithText("#${bank.p.index}", substring = true).assertDoesNotExist()
        compose.onNodeWithText("View proposal").assertDoesNotExist()
        action("apps-recent-check")
        assertEquals(ResultRoute.CheckSwap, routes.single())
        assertEquals(1, bank.sent)
        assertNotNull(bank.journal)
    }

    @Test fun restoredJournalNeverClaimsAWebsiteOrDisplaysAnExpectedProposalNumber() {
        val data = SitePayments.web()
        val bank = data.bank
        runBlocking { data.completePayment(pending = true) }
        data.visit.close()
        val empty = RecentResults { 2 }
        val saved = runBlocking { assertNotNull(ResultReader(bank, EmptySwaps).saved(data.vault, bank.scope.creator)) }
        mount(data.snapshot, data.vault, bank.scope.creator, empty, saved) { data.follow(it, empty) }
        visible("Saved payment request")
        visible("Confirmation is unknown. Check Send before trying again.")
        visible("Check Send")
        compose.onNodeWithTag("apps-recent").assertDoesNotExist()
        compose.onNodeWithText("#${bank.p.index}", substring = true).assertDoesNotExist()
        compose.onNodeWithText(data.site.host, substring = true).assertDoesNotExist()
        action("apps-saved-check")
        assertEquals(ResultRoute.Open("send/${bank.p.multisig}/${bank.p.vaultIndex}"), routes.single())
        assertNull(checks.single().recent)
        assertNotNull(bank.journal)
        assertEquals(1, bank.sent)
    }

    @Test @Config(qualifiers = "w320dp-h690dp-xhdpi")
    fun partialEvidenceOffersHistoryWithoutAutomaticNavigationOrASecondSubmission() {
        val data = SitePayments.web()
        runBlocking { data.completePayment() }
        data.visit.close()
        data.bank.rows[data.bank.p.proposalAddress] = null
        mount(data.snapshot, data.vault, data.bank.scope.creator, data.visit.results) { data.follow(it) }
        action("apps-recent-check")
        visible("Couldn’t verify this result. Check Proposals before trying again.")
        visible("View proposals")
        compose.onNodeWithTag("apps-recent").assertDoesNotExist()
        assertTrue(routes.isEmpty())
        assertEquals(0, history)
        action("apps-check-history")
        assertEquals(1, history)
        assertEquals(1, checks.size)
        assertEquals(1, data.bank.sent)
    }

    @Test fun replayWarningHasOneNativeExitAndNoSecondActionToSign() {
        var closed = 0
        compose.setContent { OsTheme { Page { DuplicateRequest { closed++ } } } }
        visible("Check the last request")
        visible("This request matches one you just reviewed. Check its status in Apps before trying again.")
        visible("Back to Apps")
        compose.onNodeWithTag("s07-create").assertDoesNotExist()
        action("apps-repeat-close")
        assertEquals(1, closed)
    }
}
