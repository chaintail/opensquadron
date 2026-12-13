package com.opensquadron.app.feature.activity

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.health.HealthBody
import com.opensquadron.app.feature.limits.LimitsBody
import com.opensquadron.app.feature.members.LimitPrecision
import com.opensquadron.app.feature.members.NATIVE
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w320dp-h720dp-xhdpi")
class ActivityScreenTest {
    @get:Rule val compose = createComposeRule()
    private val h = ActivityHarness()
    private val nav = object : ShellNavigator {
        override fun open(route: String) = Unit
        override fun back() = Unit
    }
    private val work = CoroutineScope(Dispatchers.Unconfined)
    private val export = ActivityExport()
    private val contacts = listOf(Contact(h.source, "Treasury"), Contact(h.recipient, "Supply Co"))
    private var opened: ProposalTarget? = null
    private var changed: ActivityScope? = null

    private fun store(actor: Address? = null, key: Address = h.scope.squadron) =
        ActivityLabels(RuntimeEnvironment.getApplication(), key, actor)

    private fun render(dark: Boolean = false, scale: Float = 1.4f, content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { content() } }
            }
        }
    }

    private fun feed(
        scope: ActivityScope = h.scope,
        read: (ActivityWindow) -> ActivityWindow = {
            it.copy(rows = listOf(h.view().executionLine()), highest = U64("1"), scanned = 1)
        },
    ) = ActivityFeed(scope, object : ActivitySource {
        override suspend fun load(previous: ActivityWindow) = read(previous)
        override suspend fun detail(window: ActivityWindow, entry: HistoryEntry): HistoryDetail = throw HistoryUnavailable()
    }, work) { true }

    private fun activity(flow: ActivityFeed, actor: Address? = null, night: Boolean = false, scale: Float = 1.4f) {
        val labels = store(actor)
        render(night, scale) {
            ActivityBody(flow, actor, contacts, labels, export, { changed = it }, { opened = it })
        }
    }

    private fun reach(tag: String, list: String = "s15-list"): SemanticsNodeInteraction {
        compose.onNodeWithTag(list).performScrollToNode(hasTestTag(tag))
        val node = compose.onNodeWithTag(tag).assertIsDisplayed()
        val bounds = node.fetchSemanticsNode().boundsInRoot
        val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
        assertTrue(bounds.left >= root.left && bounds.right <= root.right && bounds.width > 0 && bounds.height > 0)
        return node
    }

    @Test fun loadingEmptyUnavailableAndEndpointMismatchHaveDistinctAccessibleStates() {
        val feature = ShellRegistry.features.single { it.route == "activity" }
        assertEquals(Placement.Pushed, feature.placement)
        var mode = 0
        val flow = feed {
            when (mode) {
                0 -> it.copy(highest = U64("0"))
                1 -> error("sensitive endpoint URL")
                else -> throw HistoryMismatch()
            }
        }
        activity(flow, scale = 1.15f)
        compose.onNodeWithText("Watching").assertIsDisplayed()
        reach("s15-loading")
        compose.onNodeWithTag("s15-empty").assertDoesNotExist()
        compose.runOnIdle { flow.load() }
        reach("s15-empty")
        mode = 1
        reach("s15-refresh").assertHasClickAction().performClick()
        reach("s15-issue")
        compose.onNodeWithText(ACTIVITY_OFFLINE).assertIsDisplayed()
        compose.onNodeWithText("sensitive endpoint URL", substring = true).assertDoesNotExist()
        mode = 2
        reach("s15-refresh").performClick()
        reach("s15-issue")
        compose.onNodeWithText(ACTIVITY_MISMATCH).assertIsDisplayed()
        compose.onNodeWithTag("s15-export").assertDoesNotExist()
    }

    @Test fun largeTypeWalletCanOpenTheExactProposalAndReturnWithoutSigning() {
        val flow = feed()
        flow.load()
        activity(flow, h.f.actor, night = true)
        compose.onNodeWithText("Wallet connected").assertIsDisplayed()
        val row = reach("s15-row-p/1")
        row.assertHasClickAction()
        row.assert(hasText("Supply Co", substring = true))
        row.assert(hasText("Treasury", substring = true))
        row.assert(hasText("1.000000001 SOL"))
        row.performClick()
        reach("s15-proposal", "s15-detail").performClick()
        assertEquals("proposal/${h.f.id}/1", opened?.route)
        reach("s15-back", "s15-detail").performClick()
        reach("s15-row-p/1")
        assertEquals(0, h.f.walletCalls)
    }

    @Test fun phoneShowsV1SignedLimitsAndExactTotalUnitsWithoutChangingTheLedgerOrOpeningTheWallet() {
        val scope = h.scope.copy(tab = ActivityTab.Squadron)
        val rpc = v1HistoryRow(h.f.id)
        val entry = rpc.v1entry(h.f.id)
        val detail = verifiedDetail(entry, rpc, rpc)
        val flow = feed(scope) { previous ->
            val next = previous.append(ActivityAddress(h.f.id, null, 8999),
                HistoryPage(listOf(entry), false, null))
            next.update(next.rows.single().withDetail(scope, detail))
        }
        flow.load()
        activity(flow, night = true)
        val key = flow.window.rows.single().key
        reach("s15-row-$key").performClick()
        val list = compose.onNodeWithTag("s15-detail")
        for (label in listOf("v1 · Signed transaction settings", "Priority fee · 9007199254740993 lamports total",
            "Compute limit · 180000 units", "Account data limit · 64000 bytes", "Heap · 32768 bytes")) {
            list.performScrollToNode(hasText(label))
            compose.onNodeWithText(label).assertIsDisplayed()
        }
        reach("s15-back", "s15-detail").performClick()
        assertEquals(0, h.f.walletCalls)
    }

    @Test fun watchModeCanFilterAndRequestOnlyTheMatchingDocumentSnapshot() {
        val flow = feed {
            it.copy(rows = listOf(h.view("2", vault = 4).executionLine(), h.view().executionLine()),
                highest = U64("2"), scanned = 2)
        }
        var saved: LedgerExport? = null
        export.launch = { saved = it }
        flow.load()
        activity(flow, scale = 1.05f)
        reach("s15-filters").performClick()
        reach("s15-search").performTextReplacement("#2")
        reach("s15-filters").performClick()
        reach("s15-export").performClick()
        reach("s15-json").performClick()
        assertEquals(LedgerFormat.JSON, saved?.format)
        assertEquals("2", saved?.rows?.single()?.row?.proposal?.index?.value)
        reach("s15-clear").performClick()
        reach("s15-csv").performClick()
        assertEquals(2, saved?.rows?.size)
        assertEquals(LedgerFormat.CSV, saved?.format)
    }

    @Test fun unknownVaultAndMintCannotChangeTheFundsSource() {
        val scope = h.scope.copy(tab = ActivityTab.Funds)
        val flow = feed(scope) { it }
        flow.load()
        activity(flow, night = true)
        reach("s15-change").performClick()
        reach("s15-vault").performTextReplacement("256")
        reach("s15-apply").assertIsNotEnabled()
        reach("s15-vault").performTextReplacement("7")
        reach("s15-other").performClick()
        reach("s15-apply").assertIsNotEnabled()
        reach("s15-mint").performTextReplacement(h.f.other)
        reach("s15-apply").performClick()
        assertEquals(scope.copy(vault = 7, mint = h.f.other), changed)
        assertEquals(0, h.f.walletCalls)
    }

    @Test fun localLabelsAreIsolatedByIdentityAndSquadronAndRejectStaleEditsAfterDeletion() {
        val watch = store()
        val wallet = store(h.f.actor)
        val another = store(h.f.actor, Address(h.f.other))
        val row = h.view().executionLine()
        val original = wallet.edit(row)
        assertNull(wallet.save(row, original, "Operations") { true })
        assertEquals("Operations", wallet.list()[row.key])
        assertTrue(watch.list().isEmpty())
        assertTrue(another.list().isEmpty())
        assertNotNull(another.save(row, original, "Wrong squadron") { true })
        assertNotNull(watch.save(row, original, "Wrong identity") { true })
        assertNotNull(wallet.save(row, original, "Wrong revision") { true })
        assertNull(wallet.save(row, wallet.edit(row), "") { true })
        assertNotNull(wallet.save(row, original, "Outdated editor") { true })
        assertNotNull(wallet.save(row, wallet.edit(row), "Changed wallet") { false })
        assertNotNull(wallet.save(row, wallet.edit(row), "\u200Ehidden") { true })
        assertNotNull(wallet.save(row, wallet.edit(row), "a".repeat(81)) { true })
        assertTrue(wallet.list().isEmpty())
    }

    @Test fun narrowLimitsShowTheCapAndRecordedRemainingFirstThenFullDetailsOnRequest() {
        val entry = h.f.addLimit()
        render(scale = 1.45f) {
            Page {
                LimitsBody(h.f.snapshot, null, nav, mapOf(NATIVE to LimitPrecision.Sol), {}, {}, {}, contacts)
            }
        }
        compose.onNodeWithText("20 SOL").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Recorded remaining · 3 SOL").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Supply Co", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Recorded window", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("first payment after", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("1791234567", substring = true).assertDoesNotExist()
        compose.onNodeWithText(entry.address).assertDoesNotExist()
        compose.onNodeWithTag("s26-show-${entry.address}").performScrollTo().assertHasClickAction().performClick()
        compose.onNodeWithText(entry.address).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Last reset · Unix 1791234567").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Cap · 20000000000 base units").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s26-remove-${entry.address}").assertDoesNotExist()
    }

    @Test fun healthShowsTheExactRangeAndEvidenceGapsAtLargeTypeInDarkMode() {
        val snapshot = h.f.snapshot.copy(roster = h.f.roster.copy(transactionIndex = "47"))
        render(dark = true) { Page { HealthBody(snapshot, nav) {} } }
        compose.onNodeWithTag("s13-coverage").performScrollTo().assert(hasText("#16–#47", substring = true))
        compose.onNodeWithTag("s13-scan").performScrollTo().assertHasClickAction().performClick()
        compose.onNodeWithText("32 numbers had no proposal account.", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Signature history", substring = true).performScrollTo().assertIsDisplayed()
    }
}
