package com.opensquadron.app.feature.send

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.core.app.ActivityOptionsCompat
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.assets.*
import com.opensquadron.app.feature.home.TreasuryBody
import com.opensquadron.app.feature.home.TreasuryReads
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.test.*
import opensquadron.chaincore.tx.create.TransferProposal
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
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

/** The production screens with a synthetic account backend. No platform chooser or real camera. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class PaymentLinkScreensTest {
    private annotation class LargeSystemText

    // A modal sheet is a separate window. Set the system size before the activity exists.
    private val systemText = TestRule { next, test ->
        if (test.getAnnotation(LargeSystemText::class.java) == null) next else object : Statement() {
            override fun evaluate() {
                val previous = RuntimeEnvironment.getFontScale()
                RuntimeEnvironment.setFontScale(1.2f)
                try { next.evaluate() } finally { RuntimeEnvironment.setFontScale(previous) }
            }
        }
    }
    private val compose = createComposeRule()
    @get:Rule val ui: TestRule = RuleChain.outerRule(systemText).around(compose)
    private val app get() = RuntimeEnvironment.getApplication()
    private val clipboard get() = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    private val nav = object : ShellNavigator {
        override fun open(route: String) = error("Unexpected navigation")
        override fun back() = error("Unexpected navigation")
    }
    private fun tag(name: String) = compose.onNodeWithTag(name)
    private fun waitFor(name: String, present: Boolean = true) = compose.waitUntil(15_000) {
        compose.onAllNodesWithTag(name).fetchSemanticsNodes().isNotEmpty() == present
    }
    private fun tap(name: String) {
        waitFor(name)
        tag(name).performScrollTo().assertIsDisplayed().assertIsEnabled().performSemanticsAction(SemanticsActions.OnClick)
    }
    private fun type(name: String, value: String) {
        waitFor(name)
        tag(name).performScrollTo().assertIsDisplayed().performTextReplacement(value)
    }
    private fun value(name: String) = tag(name).fetchSemanticsNode().config[SemanticsProperties.EditableText].text
    private fun completeText(parent: String, value: String) {
        val node = compose.onNode(hasText(value) and hasAnyAncestor(hasTestTag(parent)), useUnmergedTree = true)
        node.performScrollTo().assertIsDisplayed()
        val observed = parent == "s07-review" || parent == "s07-request-note" && value.startsWith("Unverified")
        if (observed) {
            measured(node, parent, value, settled = false, report = true)
            compose.mainClock.advanceTimeBy(500)
            compose.waitForIdle()
        }
        measured(node, parent, value, settled = true, report = observed)
    }

    private fun measured(
        node: SemanticsNodeInteraction, tag: String, value: String, settled: Boolean, report: Boolean,
    ) {
        val layouts = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        val text = node.fetchSemanticsNode()
        if (report && tag == "s07-request-note") assertTrue(text.layoutInfo.density.fontScale >= 1.2f)
        val start = text.positionInRoot
        // boundsInRoot includes the clips imposed by the sheet, page and scrolling ancestors.
        val clip = text.boundsInRoot
        assertEquals(value, layout.layoutInput.text.text)
        assertTrue(layout.size.width > 0 && layout.size.height > 0 && layout.lineCount > 0)
        assertEquals(value.length, layout.getLineEnd(layout.lineCount - 1))
        for (line in 0 until layout.lineCount) {
            assertFalse(layout.isLineEllipsized(line))
            val end = layout.getLineEnd(line, visibleEnd = true)
            assertTrue(end > layout.getLineStart(line))
            val last = layout.getBoundingBox(end - 1)
            val left = minOf(layout.getLineLeft(line), last.left)
            val right = maxOf(layout.getLineRight(line), last.right)
            val top = minOf(layout.getLineTop(line), last.top)
            val bottom = maxOf(layout.getLineBottom(line), last.bottom)
            val layoutOver = maxOf(-left, -top, right - layout.size.width, bottom - layout.size.height)
            val clipOver = maxOf(clip.left - start.x - left, clip.top - start.y - top,
                start.x + right - clip.right, start.y + bottom - clip.bottom)
            val metric = "tag=$tag settled=$settled scale=${text.layoutInfo.density.fontScale} line=$line " +
                "end=$end flag=${layout.hasVisualOverflow} layout=$layoutOver clip=$clipOver"
            if (report) println("PAY_TEXT $metric")
            // Native glyph bounds are fractional. The measured Compose rectangle uses whole pixels.
            if (settled) {
                assertTrue(right > left && bottom > top, metric)
                assertTrue(layoutOver <= 1f && clipOver <= 1f, metric)
            }
        }
    }
    private fun render(night: Boolean = false, scale: Float = 1f, body: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                OsTheme(darkTheme = night) { Surface(Modifier.fillMaxSize()) { body() } }
            }
        }
    }
    private fun send(
        rig: PaymentLinkRig, picker: ActivityResultRegistryOwner? = null, scale: Float = 1f,
        load: suspend () -> SendBalances = { rig.f.balances() },
    ) {
        val book = AddressBook(app, rig.f.multisig)
        render(scale = scale) {
            val screen: @Composable () -> Unit = {
                SendScreen(rig.f.scope, rig.workflow, book, nav, ShellRegistry.features, load)
            }
            if (picker == null) screen()
            else CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                if (picker is Gallery) picker.Observe()
                screen()
            }
        }
        waitFor("s07-asset")
    }
    private fun selectUsdc() {
        tap("s07-asset")
        tap("s07-asset-$USDC")
        waitFor("s07-asset-$USDC", false)
        tag("s07-available").assertTextEquals("Available · 4 USDC")
    }

    @Test
    @Config(qualifiers = "w320dp-h780dp-xhdpi")
    fun receiveStartsWithAddressAndCopiesOnlyTheInspectedVaultRequest() {
        val f = HoldingsFixture()
        val identity = runBlocking { f.identity() }
        val accounts = runBlocking { f.assets() }
        var read by mutableStateOf<BalanceRead>(accounts)
        render(night = true, scale = 1.2f) {
            TreasuryBody(true, identity, null, TreasuryReads(), read, false, 0, null, listOf(0), 0, {},
                nav, ShellRegistry.features, {})
        }
        tap("s06-receive")
        waitFor("s06-receive-qr")
        completeText("s06-receive-copy", f.vault)
        tag("s06-request-qr").assertDoesNotExist()
        tap("s06-request-start")
        tag("s06-request-show").assertIsNotEnabled()
        type("s06-request-amount", "0.000000001")
        tap("s06-request-show")
        tag("s06-request-total").assertTextEquals("0.000000001 SOL")
        tag("s06-request-mint").assertDoesNotExist()
        tap("s06-request-edit")
        tap("s06-request-USDC")
        assertEquals("", value("s06-request-amount"))
        type("s06-request-amount", "1.0000001")
        tag("s06-request-error").assertExists()
        tag("s06-request-show").assertIsNotEnabled()
        type("s06-request-amount", "24.000001")
        tap("s06-request-show")
        tag("s06-request-total").assertTextEquals("24.000001 USDC")
        tag("s06-request-qr").performScrollTo().assertIsDisplayed()
        completeText("s06-request-mint", USDC)
        completeText("s06-request-owner", f.vault)
        tag("s06-request-share").performScrollTo().assertIsDisplayed().assertIsEnabled()
        tap("s06-request-copy")
        tag("s06-request-status").assertTextEquals("Request copied")
        val expected = "solana:" + f.vault + "?amount=24.000001&spl-token=" + USDC
        val clip = assertNotNull(clipboard.primaryClip)
        assertEquals(1, clip.itemCount)
        assertEquals(expected, clip.getItemAt(0).text.toString())
        assertTrue(clip.description.extras?.getBoolean("android.content.extra.IS_SENSITIVE") == true)
        val intent = assertNotNull(VaultRequest.make(f.multisig, 0, PaymentAsset.USDC, "24.000001", SOLANA_MAINNET))
            .shareIntent()
        assertEquals(Intent.ACTION_SEND, intent.action)
        assertEquals("text/plain", intent.type)
        assertEquals(setOf(Intent.EXTRA_TEXT), intent.extras?.keySet()?.toSet())
        assertEquals(expected, intent.getStringExtra(Intent.EXTRA_TEXT))
        assertNull(intent.data)
        assertNull(intent.component)
        tap("s06-request-back")
        tag("s06-receive-qr").assertExists()
        tap("s06-request-start")
        tap("s06-request-USDT")
        type("s06-request-amount", "1.230000")
        tap("s06-request-show")
        tag("s06-request-total").assertTextEquals("1.23 USDT")
        completeText("s06-request-mint", TETHER_MINT)
        compose.runOnIdle { read = BalanceRead.Mismatch }
        waitFor("s06-request-qr", false)
        tag("s06-request-start").assertDoesNotExist()
        tag("s06-request-share").assertDoesNotExist()
        tag("s06-receive-qr").assertExists()
    }

    @Test
    @Config(qualifiers = "w320dp-h780dp-xhdpi")
    @LargeSystemText
    fun pasteShowsAllTrustedFieldsSeparatelyThenNeedsExplicitCopyAndReview() {
        val rig = PaymentLinkRig()
        val f = rig.f
        send(rig, scale = 1.2f)
        selectUsdc()
        val before = f.calls.size
        clipboard.setPrimaryClip(ClipData.newPlainText("Request", rig.uri))
        tap("s07-paste")
        waitFor("s07-request-owner")
        tag("s07-request-amount").assertTextEquals("2 USDC")
        completeText("s07-request-owner", f.recipient.value)
        completeText("s07-request-vault", f.vault)
        completeText("s07-request-mint", USDC)
        completeText("s07-request-source", f.ata)
        completeText("s07-request-note", "Unverified text from the requester")
        completeText("s07-request-note", "SOL")
        completeText("s07-request-note", "Order 42")
        assertEquals(before, f.calls.size)
        rig.untouched()
        tap("s07-request-copy")
        waitFor("s07-payment-origin")
        assertEquals(f.recipient.value, value("s07-recipient"))
        assertEquals("2", value("s07-amount"))
        assertEquals("", value("s07-memo"))
        assertFalse(f.requests.any { f.recipient.value in it.keys })
        assertEquals(4, f.calls.count { it.second == "getGenesisHash" })
        tag("s07-review").assertDoesNotExist()
        compose.onNodeWithText("Order 42").assertDoesNotExist()
        rig.untouched()
        type("s07-amount", "2.1")
        tag("s07-payment-origin").assertTextContains("Edited after copying", substring = true)
        type("s07-amount", "2")
        tap("s07-preview")
        waitFor("s07-review")
        completeText("s07-review", "2 USDC")
        tag("s07-sim-tag").performScrollTo().assertIsDisplayed()
        tap("s07-details")
        compose.onNodeWithText(f.ata).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(f.other).assertDoesNotExist()
        compose.onNodeWithText("Order 42").assertDoesNotExist()
        rig.untouched(2)
        tap("s07-edit")
        f.rows.getValue(f.ata).bytes[108] = 2
        tap("s07-refresh")
        waitFor("s07-request-stale")
        tag("s07-preview").assertDoesNotExist()
        tap("s07-request-discard")
        waitFor("s07-recipient")
        assertEquals("", value("s07-recipient"))
        assertEquals("", value("s07-amount"))
        rig.untouched(2)
    }

    @Test fun directEntryCanBeCancelledAndAnAbsentAmountIsNeverReused() {
        val rig = PaymentLinkRig()
        val f = rig.f
        send(rig)
        type("s07-amount", "0.25")
        type("s07-recipient", f.other)
        type("s07-memo", "Original")
        val link = "solana:" + f.recipient.value + "?amount=1"
        type("s07-recipient", link)
        waitFor("s07-request-copy")
        tag("s07-request-amount").assertTextEquals("1 SOL")
        tap("s07-request-cancel")
        waitFor("s07-request-owner", false)
        assertEquals(f.other, value("s07-recipient"))
        assertEquals("0.25", value("s07-amount"))
        tap("s07-enter-request")
        type("s07-request-text", "solana:" + f.recipient.value + "?message=Please+pay")
        tap("s07-request-check")
        waitFor("s07-request-owner")
        tag("s07-request-amount").assertTextEquals("Choose an amount in SOL")
        tap("s07-request-copy")
        waitFor("s07-payment-origin")
        assertEquals("", value("s07-amount"))
        assertEquals(f.recipient.value, value("s07-recipient"))
        assertEquals("Original", value("s07-memo"))
        tap("s07-add-recipient")
        tap("s07-remove-1")
        tag("s07-payment-origin").assertDoesNotExist()
        assertEquals("", value("s07-recipient"))
        rig.untouched()
    }

    @Test fun unknownOrAmbiguousInputAndWrongAssetLeaveAllExistingRowsIntact() {
        val rig = PaymentLinkRig()
        val f = rig.f
        send(rig)
        val before = f.calls.size
        type("s07-recipient", f.other)
        type("s07-amount", "0.01")
        type("s07-recipient", rig.uri)
        tag("s07-capture-error").assertExists()
        assertEquals("0.01", value("s07-amount"))
        assertEquals(f.other, value("s07-recipient"))
        tag("s07-preview").assertIsNotEnabled()
        tap("s07-capture-dismiss")
        val ambiguous = ClipData.newPlainText("Two requests", rig.uri)
        ambiguous.addItem(ClipData.Item(f.recipient.value))
        for (clip in listOf(ambiguous, ClipData.newPlainText("Transaction", "solana:https://example.invalid/tx"),
            ClipData.newRawUri("Link", Uri.parse("content://example.invalid/tx")),
            ClipData.newIntent("Intent", Intent(Intent.ACTION_VIEW, Uri.parse(rig.uri))))) {
            clipboard.setPrimaryClip(clip)
            tap("s07-paste")
            tag("s07-capture-error").assertExists()
            tag("s07-request-copy").assertDoesNotExist()
            assertEquals(f.other, value("s07-recipient"))
            tap("s07-capture-dismiss")
        }
        tap("s07-add-recipient")
        type("s07-amount-2", "0.02")
        type("s07-recipient-2", f.recipient.value)
        type("s07-recipient-2", "solana:" + f.recipient.value + "?amount=1")
        tag("s07-capture-error-2").assertExists()
        tag("s07-request-copy").assertDoesNotExist()
        tag("s07-enter-request").assertDoesNotExist()
        tag("s07-preview").assertIsNotEnabled()
        assertEquals("0.01", value("s07-amount"))
        assertEquals(f.other, value("s07-recipient"))
        assertEquals("0.02", value("s07-amount-2"))
        assertEquals(f.recipient.value, value("s07-recipient-2"))
        assertEquals(before, f.calls.size)
        rig.untouched()
    }

    @Test fun delayedBalanceReturnAfterClosingIsIgnoredEvenWhenFundsAreAvailable() {
        val rig = PaymentLinkRig()
        val f = rig.f
        val entered = CompletableDeferred<Unit>()
        val resume = CompletableDeferred<Unit>()
        var reads = 0
        send(rig) {
            val result = f.balances()
            if (++reads == 2) {
                entered.complete(Unit)
                resume.await()
            }
            result
        }
        type("s07-recipient", f.other)
        type("s07-amount", "0.25")
        type("s07-recipient", "solana:" + f.recipient.value + "?amount=1")
        tap("s07-request-copy")
        compose.waitUntil(10_000) { entered.isCompleted }
        tag("s07-request-copy").assertIsNotEnabled()
        compose.onNodeWithContentDescription("Close").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("s07-request-owner", false)
        resume.complete(Unit)
        compose.waitForIdle()
        assertEquals(f.other, value("s07-recipient"))
        assertEquals("0.25", value("s07-amount"))
        tag("s07-payment-origin").assertDoesNotExist()
        tag("s07-preview").assertIsEnabled()
        assertEquals(2, reads)
        rig.untouched()
    }

    @Test fun concurrentBalanceChangeDoesNotCopyOverThePriorDraftOrStartAReview() {
        val rig = PaymentLinkRig()
        val f = rig.f
        send(rig)
        selectUsdc()
        type("s07-recipient", f.other)
        type("s07-amount", "1.5")
        type("s07-recipient", rig.uri)
        waitFor("s07-request-copy")
        f.add(f.ata, 3_000_000, visible = false)
        tap("s07-request-copy")
        waitFor("s07-error")
        tag("s07-review").assertDoesNotExist()
        tag("s07-payment-origin").assertDoesNotExist()
        compose.onNodeWithText("Refresh balances").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        waitFor("s07-available")
        tag("s07-available").assertTextEquals("Available · 3 USDC")
        assertEquals(f.other, value("s07-recipient"))
        assertEquals("1.5", value("s07-amount"))
        rig.untouched()
    }

    /** Exercise the platform picker contract and real image reader. The registry records delivery
     * separately from the content read and the result visible on the native sheet. */
    private inner class Gallery(var immediate: Boolean) : ActivityResultRegistryOwner {
        private val image = Uri.parse("content://local.example/requests/vault.png")
        var opened = 0
        private var delivered = false
        private var request = -1
        private val lifecycle = mutableListOf<String>()
        private var stream: ByteArrayInputStream? = null
        private var expected = 0
        private var digest = ""
        @Volatile private var offered: MutableState<*>? = null

        fun supply(bytes: ByteArray) {
            offered = null
            expected = bytes.size
            digest = TransferProposal.sha256Hex(bytes)
            stream = ByteArrayInputStream(bytes).also { shadowOf(app.contentResolver).registerInputStream(image, it) }
        }

        override val activityResultRegistry: ActivityResultRegistry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                options: ActivityOptionsCompat?) {
                assertTrue(contract is ActivityResultContracts.GetContent)
                assertEquals("image/*", input as? String)
                assertEquals(-1, request)
                opened++
                delivered = false
                request = requestCode
                if (immediate) deliver()
            }
        }

        fun deliver(cancelled: Boolean = false) {
            val code = request
            check(code != -1)
            request = -1
            delivered = if (cancelled) activityResultRegistry.dispatchResult(code, Activity.RESULT_CANCELED, null)
                else activityResultRegistry.dispatchResult(code, Activity.RESULT_OK, Intent().setData(image))
            assertTrue(delivered)
        }

        @Composable
        fun Observe() {
            val activity = LocalActivity.current as ComponentActivity
            DisposableEffect(activity) {
                val observer = LifecycleEventObserver { _, event -> lifecycle.add(event.name) }
                activity.lifecycle.addObserver(observer)
                // Record whether the form accepted this request independently of the second
                // dialog window. Keep only its state holder and never log payment contents.
                val updates = Snapshot.registerApplyObserver { changes, _ ->
                    if (offered == null) {
                        for (change in changes) {
                            if (change is MutableState<*> && change.value is PaymentOffer) {
                                offered = change
                                break
                            }
                        }
                    }
                }
                onDispose {
                    updates.dispose()
                    activity.lifecycle.removeObserver(observer)
                }
            }
        }

        fun hasDelivery(): Boolean = delivered && request == -1

        fun verify(expectedState: String, failure: Throwable? = null) {
            fun has(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
            fun text(value: String) = compose.onAllNodesWithText(value, substring = true).fetchSemanticsNodes().isNotEmpty()
            val offer = compose.runOnIdle {
                val holder = offered
                when {
                    holder == null -> "unseen"
                    holder.value is PaymentOffer -> "active"
                    else -> "cleared"
                }
            }
            val remaining = requireNotNull(stream).available()
            val state = when {
                !delivered -> "no-result"
                has("s07-request-owner") -> "resolved"
                text("Couldn’t read one complete code") -> "refused"
                text("Image picker unavailable") -> "unavailable"
                text("Reading image") -> "busy"
                has("s07-capture-error") -> "capture-error"
                has("s07-input-problem") -> "rejected"
                has("s07-scanned") -> "address"
                has("s07-qr-image") -> "picker"
                has("s07-preview") -> "form"
                else -> "no-form"
            }
            val trace = "immediate=$immediate launch=$opened delivered=$delivered bytes=$expected read=${expected - remaining} " +
                "state=$state sha=$digest lifecycle=${lifecycle.joinToString(",")} offer=$offer"
            println("PAY_GALLERY $trace")
            if (failure != null) throw AssertionError(trace, failure)
            assertEquals(expectedState, state, trace)
            assertEquals(if (state == "picker") expected else 0, remaining, trace)
        }
    }

    private fun requestPng(request: VaultRequest): ByteArray {
        val bitmap = Bitmap.createBitmap(requestPixels(request), QR_SIDE, QR_SIDE, Bitmap.Config.ARGB_8888)
        return try {
            ByteArrayOutputStream().use { data ->
                assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, data))
                data.toByteArray()
            }
        } finally { bitmap.recycle() }
    }

    private fun expectRecipient(picker: Gallery) {
        // The decoder runs on Dispatchers.IO, then returns to the form on the main
        // looper. Drain that return before looking for the separate review dialog.
        val failure = runCatching {
            compose.waitUntil(15_000) {
                compose.runOnIdle { picker.hasDelivery() } &&
                    compose.onAllNodesWithTag("s07-request-owner").fetchSemanticsNodes().isNotEmpty()
            }
        }.exceptionOrNull()
        picker.verify("resolved", failure)
    }

    @Test fun receiveQrThroughSyntheticGalleryResolvesTheFullVaultBeforeAnyCopy() {
        val rig = PaymentLinkRig()
        val f = rig.f
        val request = assertNotNull(VaultRequest.make(f.multisig, 3, PaymentAsset.SOL, "0.000000001", SOLANA_MAINNET))
        val picker = Gallery(immediate = true)
        picker.supply(requestPng(request))
        send(rig, picker)
        val before = f.calls.size
        tap("s07-scan")
        tap("s07-qr-image")
        expectRecipient(picker)
        assertEquals(1, picker.opened)
        completeText("s07-request-owner", request.vault.value)
        completeText("s07-request-vault", f.vault)
        tag("s07-request-amount").assertTextEquals("0.000000001 SOL")
        assertEquals(before, f.calls.size)
        rig.untouched()
        tap("s07-request-copy")
        waitFor("s07-payment-origin")
        assertEquals(request.vault.value, value("s07-recipient"))
        assertEquals("0.000000001", value("s07-amount"))
        assertFalse(f.requests.any { request.vault.value in it.keys })
        rig.untouched()
    }

    @Test fun galleryCancellationAndInvalidImageNeverCopyAndValidRetryStillNeedsApproval() {
        val rig = PaymentLinkRig()
        val request = assertNotNull(VaultRequest.make(rig.f.multisig, 3, PaymentAsset.SOL, "0.000000001", SOLANA_MAINNET))
        val picker = Gallery(immediate = false)
        val png = requestPng(request)
        picker.supply(png)
        send(rig, picker)
        val before = rig.f.calls.size
        tap("s07-scan")
        tap("s07-qr-image")
        tag("s07-qr-image").assertIsNotEnabled()
        compose.runOnIdle { picker.deliver(cancelled = true) }
        tag("s07-qr-image").assertIsEnabled()
        picker.verify("picker")
        tag("s07-request-owner").assertDoesNotExist()
        picker.supply(byteArrayOf(1, 2, 3))
        tap("s07-qr-image")
        compose.runOnIdle { picker.deliver() }
        compose.waitUntil(15_000) {
            compose.onAllNodesWithText("Couldn’t read one complete code", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        picker.verify("refused")
        tag("s07-request-owner").assertDoesNotExist()
        picker.supply(png)
        tap("s07-qr-image")
        compose.runOnIdle { picker.deliver() }
        expectRecipient(picker)
        completeText("s07-request-owner", request.vault.value)
        assertEquals(3, picker.opened)
        compose.onNodeWithContentDescription("Close").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("s07-request-owner", false)
        assertEquals("", value("s07-recipient"))
        assertEquals("", value("s07-amount"))
        assertEquals(before, rig.f.calls.size)
        rig.untouched()
    }

    @Test fun repeatedValidGalleryResultsReachTheSameReviewWithImmediateAndDelayedDelivery() {
        val rig = PaymentLinkRig()
        val request = assertNotNull(VaultRequest.make(rig.f.multisig, 3, PaymentAsset.SOL, "0.000000001", SOLANA_MAINNET))
        val picker = Gallery(immediate = true)
        val png = requestPng(request)
        send(rig, picker)
        val before = rig.f.calls.size
        repeat(8) { iteration ->
            picker.immediate = iteration % 2 == 0
            picker.supply(png)
            tap("s07-scan")
            tap("s07-qr-image")
            if (!picker.immediate) compose.runOnIdle { picker.deliver() }
            expectRecipient(picker)
            completeText("s07-request-owner", request.vault.value)
            tag("s07-request-amount").assertTextEquals("0.000000001 SOL")
            compose.onNodeWithContentDescription("Close").performSemanticsAction(SemanticsActions.OnClick)
            waitFor("s07-request-owner", false)
            assertEquals("", value("s07-recipient"))
            assertEquals("", value("s07-amount"))
        }
        assertEquals(8, picker.opened)
        assertEquals(before, rig.f.calls.size)
        rig.untouched()
    }

    @Test fun activeWebsiteReviewHasNoEditableRecipientOrRequestEntry() {
        val rig = PaymentLinkRig()
        val f = rig.f
        val bytes = rig.bank.p.compactMessage()
        val site = ImportedTransfer(f.multisig, 0, f.creator, f.recipient, f.token, "2000000", bytes, bytes,
            "pay.example") { true }
        clipboard.setPrimaryClip(ClipData.newPlainText("Other address", "solana:" + f.other + "?amount=1"))
        var closed = false
        var fontScale by mutableFloatStateOf(1f)
        render {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                Page {
                    ImportedTransferPanel(site, f.scope, f.rpc, rig.workflow, { it == f.scope }, { closed = true },
                        { _, _, _ -> error("No submission") })
                }
            }
        }
        waitFor("s07-review")
        compose.onNodeWithText("pay.example").performScrollTo().assertIsDisplayed()
        completeText("s07-review", "2 USDC")
        compose.runOnIdle { fontScale = 1.35f }
        completeText("s07-review", "2 USDC")
        for (tag in listOf("s07-amount", "s07-recipient", "s07-scan", "s07-paste", "s07-enter-request",
            "s07-payment-origin", "s07-request-copy")) compose.onNodeWithTag(tag).assertDoesNotExist()
        tap("s07-edit")
        assertTrue(closed)
        rig.untouched(2)
    }
}
