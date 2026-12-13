package com.opensquadron.app.feature.activity

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.core.app.ActivityOptionsCompat
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.addressbook.rememberContacts
import com.opensquadron.app.shell.theme.OsTheme
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import kotlin.test.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import org.junit.runners.model.Statement
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Use the real export screen, document contract, callback and writer. An in-memory document
 * stream and injected activity result replace the system picker and external storage. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ActivityPrivacyScreensTest {
    private val systemText = TestRule { next, _ -> object : Statement() {
        override fun evaluate() {
            val previous = RuntimeEnvironment.getFontScale()
            RuntimeEnvironment.setFontScale(1.3f)
            try { next.evaluate() } finally { RuntimeEnvironment.setFontScale(previous) }
        }
    } }
    private val compose = createComposeRule()
    @get:Rule val ui: TestRule = RuleChain.outerRule(systemText).around(compose)
    private val h = ActivityHarness()
    private val row = h.view().executionLine()
    private val app get() = RuntimeEnvironment.getApplication()
    private val book by lazy { AddressBook(app, h.scope.squadron) }
    private val labels by lazy { ActivityLabels(app, h.scope.squadron, null) }
    private var member by mutableStateOf<Address?>(null)
    private var instance by mutableIntStateOf(0)
    @Volatile private var live = true
    private var replaceRow = false
    private var noPicker = false
    private lateinit var export: ActivityExport
    private val requests = mutableListOf<Int>()
    private val picker = object : ActivityResultRegistryOwner {
        override val activityResultRegistry: ActivityResultRegistry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                options: ActivityOptionsCompat?) {
                requests += requestCode
                val intent = contract.createIntent(app, input)
                assertTrue(contract is ActivityResultContracts.CreateDocument)
                assertEquals(Intent.ACTION_CREATE_DOCUMENT, intent.action)
                val ledger = assertNotNull(export.pending)
                assertEquals(ledger.name, intent.getStringExtra(Intent.EXTRA_TITLE))
                assertFalse(ledger.name.contains("Private", ignoreCase = true))
                assertEquals(if (ledger.format == LedgerFormat.JSON) "application/json" else "text/csv", intent.type)
                if (noPicker) throw ActivityNotFoundException()
            }
        }
    }

    private val feed = ActivityFeed(h.scope, object : ActivitySource {
        override suspend fun load(previous: ActivityWindow): ActivityWindow {
            val line = if (replaceRow) h.view("2", vault = 7).executionLine() else row
            return previous.copy(rows = listOf(line), highest = U64(if (replaceRow) "2" else "1"), scanned = 1)
        }
        override suspend fun detail(window: ActivityWindow, entry: HistoryEntry): HistoryDetail = throw HistoryUnavailable()
    }, CoroutineScope(Dispatchers.Unconfined)) { live }

    private fun mount(named: Boolean = true) {
        assertTrue(book.prefs.edit().clear().commit())
        assertTrue(labels.preferences.edit().clear().commit())
        if (named) {
            assertNull(book.save("=Private, \"shop\"", h.recipient))
            assertNull(labels.save(row, labels.edit(row), "Private memo") { true })
        }
        feed.load()
        compose.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                OsTheme(darkTheme = false) {
                    Surface(Modifier.fillMaxSize()) {
                        key(instance) {
                            assertTrue(picker === LocalActivityResultRegistryOwner.current)
                            val files = rememberExport(feed, book)
                            SideEffect { export = files }
                            ActivityBody(feed, member, rememberContacts(book), labels, files, {}, {})
                        }
                    }
                }
            }
        }
        reach("export").performClick()
    }

    private fun reach(id: String): SemanticsNodeInteraction {
        val tag = "s15-$id"
        compose.onNodeWithTag("s15-list").performScrollToNode(hasTestTag(tag))
        return compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed()
    }

    private fun optIn() {
        reach("export-labels").assertIsOff().performClick().assertIsOn()
    }

    private fun open(format: String = "csv", named: Boolean = true): Int {
        if (named) optIn()
        val before = requests.size
        val button = reach(format).assertIsEnabled()
        val files = export
        var offered: LedgerExport? = null
        var allowed = false
        compose.runOnIdle {
            val submit = files.launch
            files.launch = {
                offered = it
                allowed = it.current()
                submit(it)
            }
        }
        button.performClick()
        // Settle the main looper, including composition and the launch effect, before inspecting
        // this registry. A wall-clock wait on a plain list doesn't drain the paused looper.
        compose.runOnIdle {
            val stage = "offered=${offered != null} allowed=$allowed current=${offered?.current()} " +
                "same=${files === export} pending=${files.pending != null} message=${files.message}"
            assertEquals(before + 1, requests.size, stage)
        }
        if (!noPicker) assertEquals(named, assertNotNull(export.pending).includeLabels)
        return requests.last()
    }

    private fun deliver(code: Int, sink: OutputStream?, wait: Boolean = true) {
        val uri = Uri.parse("content://com.opensquadron.synthetic/report/$code")
        if (sink != null) shadowOf(app.contentResolver).registerOutputStream(uri, sink)
        compose.runOnIdle {
            val registry = picker.activityResultRegistry
            if (sink == null) registry.dispatchResult(code, Activity.RESULT_CANCELED, null)
            else registry.dispatchResult(code, Activity.RESULT_OK, Intent().setData(uri))
        }
        if (wait) compose.waitUntil(15_000) { compose.runOnIdle { export.pending == null } }
        compose.waitForIdle()
    }

    private fun saved(code: Int): ByteArray {
        val stream = ByteArrayOutputStream()
        deliver(code, stream)
        assertFalse(export.failed, export.message)
        assertTrue(stream.size() > 0)
        return stream.toByteArray()
    }

    private fun refused(code: Int) {
        val stream = ByteArrayOutputStream()
        deliver(code, stream)
        assertEquals(0, stream.size())
        assertTrue(export.failed)
        assertTrue(export.message.orEmpty().startsWith("Activity changed."))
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
    fun namedJsonIsOneFileOnlyAtLargeSystemTextAndNextCsvStillHasAddresses() {
        mount()
        reach("export-labels").assertIsOff()
        visible("One matching entry. Public keys and chain data stay in the file.")
        visible("Include local labels")
        visible("Private labels and contact names are excluded.")
        optIn()
        visible("This file will include private labels and contact names.")
        reach("export-labels").performClick().assertIsOff()
        val code = open("json")
        reach("export-labels").assertIsOff().assertIsNotEnabled()
        val named = saved(code)
        assertEquals("Saved one entry as JSON.", export.message)
        assertTrue("Private memo" in named.decodeToString())
        assertTrue("=Private," in named.decodeToString())
        saveSyntheticReport("picker-named.json", named)
        reach("export-labels").assertIsOff()
        val csv = saved(open(named = false))
        assertEquals("Saved one entry as CSV.", export.message)
        assertFalse("Private" in csv.decodeToString())
        assertTrue(h.recipient.value in csv.decodeToString())
        saveSyntheticReport("picker-default.csv", csv)
        assertEquals("Private memo", labels.list()[row.key])
        assertEquals("=Private, \"shop\"", book.list().single().name)
    }

    @Test fun searchStillMatchesLocalDataButChangingFiltersRevokesThePendingReport() {
        mount()
        reach("filters").performClick()
        val code = open()
        reach("search").performTextReplacement("Private memo")
        reach("export-labels").assertIsOff()
        refused(code)
        reach("filters").performClick()
        visible("One matching entry. Public keys and chain data stay in the file.")
        val body = saved(open("json", named = false)).decodeToString()
        assertFalse("Private" in body)
        assertTrue(h.recipient.value in body)
        optIn()
        reach("clear").performClick()
        reach("export-labels").assertIsOff()
        optIn()
        reach("export").performClick()
        reach("export").performClick()
        reach("export-labels").assertIsOff()
    }

    @Test fun theDocumentContractAcceptsOneDirectPublicReportAndDoesNotReuseItsResult() {
        mount()
        val rows = ActivityFilters().apply(listOf(row), emptyList(), emptyMap())
        val ledger = LedgerExport(h.scope, rows, LedgerFormat.CSV, "1 checked")
        compose.runOnIdle {
            export.launch(ledger)
            assertSame(ledger, export.pending)
        }
        compose.runOnIdle {
            assertEquals(1, requests.size, "pending=${export.pending != null} message=${export.message}")
        }
        assertEquals(ledger.asText(), saved(requests.single()).decodeToString())
        val duplicate = ByteArrayOutputStream()
        deliver(requests.single(), duplicate)
        assertEquals(0, duplicate.size())
    }

    @Test fun cancelledOrUnavailablePickerAndPartialSaveNeverCarryConsentToRetry() {
        mount()
        deliver(open(), null)
        assertNull(export.message)
        noPicker = true
        open()
        assertEquals("Couldn’t open the file picker.", export.message)
        assertTrue(export.failed)
        noPicker = false
        val bytes = ByteArrayOutputStream()
        deliver(open(), object : OutputStream() {
            override fun write(value: Int) {
                if (bytes.size() >= 9) throw IOException("Synthetic full disk")
                bytes.write(value)
            }
        })
        assertEquals(9, bytes.size())
        assertTrue(export.failed)
        assertTrue("incomplete" in export.message.orEmpty())
        assertFalse("Private" in saved(open(named = false)).decodeToString())
    }

    @Test fun refreshCannotDeliverLateUrisAcrossTwoCsvRequestsOrReuseConsentForNewRows() {
        mount()
        val previous = open()
        reach("refresh").performClick()
        reach("export-labels").assertIsOff()
        val next = open(named = false)
        assertNotEquals(previous, next)
        val obsolete = ByteArrayOutputStream()
        deliver(previous, obsolete, wait = false)
        assertEquals(0, obsolete.size())
        assertNotNull(export.pending)
        assertFalse("Private" in saved(next).decodeToString())
        optIn()
        replaceRow = true
        reach("refresh").performClick()
        reach("export-labels").assertIsOff()
        val current = saved(open(named = false)).decodeToString()
        assertTrue("Vault 7" in current)
        assertFalse("Private" in current)
    }

    @Test fun renamingTheRecipientOrLabelWhileChoosingAFileRefusesTheOldSnapshot() {
        mount()
        val first = open()
        compose.runOnIdle { assertNull(book.save("Private new", h.recipient, book.list().single())) }
        refused(first)
        val second = open()
        compose.runOnIdle { assertNull(labels.save(row, labels.edit(row), "Private changed") { true }) }
        refused(second)
        val third = open("json")
        val bytes = saved(third).decodeToString()
        assertTrue("Private new" in bytes && "Private changed" in bytes)
        assertFalse("Private memo" in bytes)
    }

    @Test fun changingMemberOrSessionAndLeavingTheScreenInvalidatePreviousResults() {
        mount()
        val first = open()
        compose.runOnIdle { member = h.f.actor }
        refused(first)
        val second = open()
        live = false
        refused(second)
        live = true
        val third = open()
        val previous = export
        compose.runOnIdle { instance++ }
        reach("export").performClick()
        reach("export-labels").assertIsOff()
        assertNotSame(previous, export)
        val sink = ByteArrayOutputStream()
        deliver(third, sink)
        assertEquals(0, sink.size())
        assertNull(export.pending)
        assertFalse("Private" in saved(open(named = false)).decodeToString())
    }

    @Test fun unmatchedNamesAndEmptyFiltersDoNotOfferPrivateFieldsOrSaveAnEmptyFile() {
        mount(named = false)
        compose.runOnIdle { assertNull(book.save("Private unused", Address(h.f.other))) }
        reach("csv").assertIsEnabled()
        compose.onNodeWithTag("s15-export-labels").assertDoesNotExist()
        assertFalse("Private" in saved(open(named = false)).decodeToString())
        reach("filters").performClick()
        reach("search").performTextReplacement("No such entry")
        reach("json").assertIsNotEnabled()
        compose.onNodeWithTag("s15-export-labels").assertDoesNotExist()
        assertEquals(1, requests.size)
    }
}
