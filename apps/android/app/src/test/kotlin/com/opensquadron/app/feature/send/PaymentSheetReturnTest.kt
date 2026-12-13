package com.opensquadron.app.feature.send

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.core.app.ActivityOptionsCompat
import androidx.lifecycle.Lifecycle
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.assets.*
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.test.*
import kotlinx.coroutines.CompletableDeferred
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Exercise lifecycle changes independently of the same-image, alternating delivery control. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class PaymentSheetReturnTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val rig = PaymentLinkRig()
    private val f = rig.f
    private val request = requireNotNull(VaultRequest.make(f.multisig, 3, PaymentAsset.SOL, "0.000000001", SOLANA_MAINNET))
    private val image = Uri.parse("content://local.example/requests/returned.png")
    private val nav = object : ShellNavigator {
        override fun open(route: String) = error("Unexpected navigation")
        override fun back() = error("Unexpected navigation")
    }
    private var code: Int? = null
    private val picker = object : ActivityResultRegistryOwner {
        override val activityResultRegistry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                options: ActivityOptionsCompat?) {
                assertTrue(contract is ActivityResultContracts.GetContent)
                assertEquals("image/*", input as? String)
                assertNull(code)
                code = requestCode
            }
        }
    }
    private var reads = 0
    private val checking = CompletableDeferred<Unit>()
    private val completion = CompletableDeferred<Unit>()

    private fun node(tag: String) = compose.onNodeWithTag(tag)
    private fun waitFor(tag: String, visible: Boolean = true) = compose.waitUntil(15_000) {
        compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() == visible
    }
    private fun tap(tag: String) {
        waitFor(tag)
        node(tag).performScrollTo().assertIsDisplayed().assertIsEnabled().performSemanticsAction(SemanticsActions.OnClick)
    }
    private fun type(tag: String, text: String) {
        node(tag).performScrollTo().assertIsDisplayed().performTextReplacement(text)
    }
    private fun value(tag: String) = node(tag).fetchSemanticsNode().config[SemanticsProperties.EditableText].text

    // This is the Compose root of the modal, distinct from the activity's layout.
    private fun root(tag: String): Any = generateSequence(node(tag).fetchSemanticsNode()) { it.parent }.last().layoutInfo

    private fun form() {
        val book = AddressBook(compose.activity.applicationContext, f.multisig)
        compose.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                OsTheme(darkTheme = false) {
                    Surface(Modifier.fillMaxSize()) {
                        SendScreen(f.scope, rig.workflow, book, nav, ShellRegistry.features) {
                            val balances = f.balances()
                            if (++reads == 2) {
                                checking.complete(Unit)
                                completion.await()
                            }
                            balances
                        }
                    }
                }
            }
        }
        waitFor("s07-recipient")
        type("s07-recipient", f.other)
        type("s07-amount", "0.25")
        type("s07-memo", "Keep this draft")
    }

    private fun roundTrip() {
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        assertEquals(Lifecycle.State.CREATED, scenario.state)
        scenario.moveToState(Lifecycle.State.RESUMED)
        assertEquals(Lifecycle.State.RESUMED, scenario.state)
    }

    private fun unchanged() {
        assertEquals(f.other, value("s07-recipient"))
        assertEquals("0.25", value("s07-amount"))
        assertEquals("Keep this draft", value("s07-memo"))
        node("s07-payment-origin").assertDoesNotExist()
        node("s07-review").assertDoesNotExist()
        rig.untouched()
    }

    private fun supply(): ByteArrayInputStream {
        val bitmap = Bitmap.createBitmap(requestPixels(request), QR_SIDE, QR_SIDE, Bitmap.Config.ARGB_8888)
        val png = try {
            ByteArrayOutputStream().use {
                assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                ByteArrayInputStream(it.toByteArray())
            }
        } finally {
            bitmap.recycle()
        }
        shadowOf(compose.activity.contentResolver).registerInputStream(image, png)
        return png
    }

    @Test fun returningFromGalleryKeepsOneSheetAndInterruptingTheCopyPreservesTheDraft() {
        form()
        val png = supply()
        tap("s07-scan")
        val modal = root("s07-qr-image")
        assertNotSame(root("s07-recipient"), modal)
        tap("s07-qr-image")
        roundTrip()
        compose.runOnIdle {
            val requestCode = assertNotNull(code)
            assertTrue(picker.activityResultRegistry.dispatchResult(requestCode, Activity.RESULT_OK, Intent().setData(image)))
        }
        waitFor("s07-request-owner")
        assertSame(modal, root("s07-request-owner"))
        assertEquals(0, png.available())
        node("s07-qr-image").assertDoesNotExist()
        node("s07-request-amount").assertTextEquals("0.000000001 SOL")
        compose.onNode(hasText(request.vault.value) and hasAnyAncestor(hasTestTag("s07-request-owner")),
            useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        unchanged()
        assertEquals(1, reads)
        tap("s07-request-copy")
        compose.waitUntil(10_000) { checking.isCompleted }
        roundTrip()
        completion.complete(Unit)
        waitFor("s07-request-owner", false)
        node("s07-preview").assertIsEnabled()
        unchanged()
        assertEquals(2, reads)

        // A fresh, explicit entry still needs a new copy and a new balance observation.
        tap("s07-enter-request")
        val manual = root("s07-request-text")
        type("s07-request-text", request.uri)
        tap("s07-request-check")
        waitFor("s07-request-copy")
        assertSame(manual, root("s07-request-copy"))
        unchanged()
        tap("s07-request-copy")
        waitFor("s07-payment-origin")
        assertEquals(request.vault.value, value("s07-recipient"))
        assertEquals("0.000000001", value("s07-amount"))
        assertEquals("Keep this draft", value("s07-memo"))
        assertEquals(3, reads)
        rig.untouched()
    }

    @Test fun aClosedPickerCannotReopenAReviewOnTheNextScan() {
        form()
        val png = supply()
        val before = png.available()
        tap("s07-scan")
        tap("s07-qr-image")
        val abandoned = assertNotNull(code)
        compose.onNodeWithContentDescription("Close").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("s07-qr-image", false)
        tap("s07-scan")
        compose.runOnIdle {
            picker.activityResultRegistry.dispatchResult(abandoned, Activity.RESULT_OK, Intent().setData(image))
        }
        node("s07-qr-image").assertIsEnabled()
        node("s07-request-owner").assertDoesNotExist()
        assertEquals(before, png.available())
        compose.onNodeWithContentDescription("Close").performSemanticsAction(SemanticsActions.OnClick)
        waitFor("s07-qr-image", false)
        node("s07-preview").assertIsEnabled()
        unchanged()
        assertEquals(1, reads)
    }
}
