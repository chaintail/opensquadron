package com.opensquadron.app.feature.send

import android.os.SystemClock
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.addressbook.AddressBookFeature
import com.opensquadron.app.feature.addressbook.Contacts
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class TransferScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = TransferFixture()
    private val app get() = RuntimeEnvironment.getApplication()
    private val book by lazy { AddressBook(app, f.scope.multisig) }
    private val routes = mutableListOf<String>()
    private val nav = object : ShellNavigator {
        override fun open(route: String) { routes += route }
        override fun back() = Unit
    }

    private fun render(dark: Boolean = false, scale: Float = 1f, content: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { content() } }
            }
        }
    }

    private fun awaitTag(tag: String) {
        compose.waitUntil(10_000) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun phoneKeepsAmountAndAddressExplicitThroughPreviewAndEdit() {
        assertTrue(SendFeature in ShellRegistry.features && AddressBookFeature in ShellRegistry.features)
        assertEquals("send/${f.p.multisig}/0", SendFeature.routeTo(f.scope.multisig, 0))
        val workflow = f.workflow()
        render {
            SendScreen(f.scope, workflow, book, nav, ShellRegistry.features) {
                SendBalances(listOf(f.holding), f.hash.slot, false)
            }
        }
        awaitTag("s07-amount")
        compose.onNodeWithTag("s07-amount").performScrollTo().performTextReplacement("1.25")
        compose.onNodeWithTag("s07-recipient").performScrollTo().performTextReplacement(f.recipient.value)
        f.now = SystemClock.elapsedRealtime()
        compose.onNodeWithTag("s07-preview").performScrollTo().performClick()
        awaitTag("s07-review")
        compose.onNodeWithTag("s07-payee").assertExists()
        compose.onNodeWithTag("s07-preview-fee").performScrollTo().assertIsDisplayed()
        compose.onNode(hasContentDescription("Hold to propose 1.25 SOL to ${f.p.recipient}"))
            .performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s07-edit").performScrollTo().performClick()
        compose.onNodeWithText("1.25").assertExists()
        compose.onNodeWithText(f.recipient.value).assertExists()
        assertEquals(0, f.walletCalls)
    }

    @Test @Config(qualifiers = "w1280dp-h800dp-mdpi")
    fun importedTokenReviewShowsRentAndIdentityWithoutEditableFields() {
        val t = TransferFixture(TransferAsset.Token(USDC, 6, Programs.TOKEN, true), "1000000")
        val source = ImportedTransfer(t.scope.multisig, 0, t.scope.creator, t.recipient, t.asset, t.amount,
            t.p.compactMessage(), byteArrayOf(1), "vault.example", { true })
        t.now = SystemClock.elapsedRealtime()
        val review = runBlocking { source.preview(t.scope, t, t.workflow()) }
        render(dark = true, scale = 1.3f) { Page { Review(review, null, {}, {}, source) } }
        compose.onNodeWithText("vault.example").assertExists()
        compose.onNodeWithTag("s07-amount").assertDoesNotExist()
        compose.onNodeWithTag("s07-recipient").assertDoesNotExist()
        compose.onNodeWithTag("s07-ata-rent").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s07-details").performScrollTo().performClick()
        compose.onNodeWithText("Raw amount · 1000000", useUnmergedTree = true).assertExists()
        compose.onNode(hasContentDescription("Hold to propose 1 USDC to ${t.p.recipient}")).assertExists()
        assertEquals(0, t.walletCalls)
    }

    @Test fun phoneAddsContactFlagsDuplicateAndReviewsEveryLineBeforeEditing() {
        val pair = TransferFixture(amount = "1", extra = listOf(TransferLine(otherPayee(2), "2001000000")))
        val workflow = pair.workflow()
        assertNull(book.save("Second recipient", Address(otherPayee(2))))
        render(dark = true, scale = 1.25f) {
            SendScreen(pair.scope, workflow, book, nav, ShellRegistry.features) {
                SendBalances(listOf(pair.holding), pair.hash.slot, false)
            }
        }
        fun tag(name: String) = compose.onNodeWithTag("s07-$name")
        awaitTag("s07-amount")
        tag("amount").performScrollTo().performTextReplacement("0.000000001")
        tag("recipient").performScrollTo().performTextReplacement(pair.p.recipient)
        tag("add-recipient").performScrollTo().performClick()
        tag("amount-2").performScrollTo().performTextReplacement("2.001")
        tag("recipient-2").performScrollTo().performTextReplacement(pair.p.recipient)
        tag("duplicate-2").assertExists()
        tag("preview").performScrollTo().performClick()
        tag("input-problem").assertExists()
        assertEquals(0, pair.simulations)
        tag("address-book-2").performScrollTo().performClick()
        val picker = "pick-${otherPayee(2)}"
        // Material's modal sheet is a separate window. Drive its accessible button directly.
        tag(picker).performScrollTo().assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("s07-$picker").fetchSemanticsNodes().isEmpty() }
        tag("recipient").assertTextContains(pair.p.recipient)
        tag("recipient-2").assertTextContains(otherPayee(2))
        tag("input-problem").assertDoesNotExist()
        tag("duplicate-2").assertDoesNotExist()
        tag("total").assertTextContains("2.001000001 SOL total")
        pair.now = SystemClock.elapsedRealtime()
        tag("preview").performScrollTo().performClick()
        awaitTag("s07-review")
        tag("line-1").performScrollTo().assertIsDisplayed().assertTextContains("1. 0.000000001 SOL")
        tag("line-2").performScrollTo().assertIsDisplayed().assertTextContains("2. 2.001 SOL")
        tag("payee-2").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Second recipient").assertExists()
        compose.onNode(hasContentDescription("Hold to propose 2.001000001 SOL to 2 recipients")).assertExists()
        tag("edit").performScrollTo().performClick()
        tag("create").assertDoesNotExist()
        tag("amount-2").performScrollTo().performTextReplacement("1")
        tag("total").assertTextContains("1.000000001 SOL total")
        tag("remove-1").performScrollTo().performClick()
        tag("amount").assertTextContains("1")
        tag("recipient").assertTextContains(otherPayee(2))
        tag("total").assertDoesNotExist()
        assertEquals(0, pair.walletCalls)
    }

    @Test fun phoneConfirmsTwoTokenAccountsInOneHoldAndSavesOneReceipt() {
        val pair = TransferFixture(TransferAsset.Token(USDC, 6, Programs.TOKEN, true), "100000000",
            extra = listOf(TransferLine(otherPayee(2), "1")))
        val workflow = pair.workflow()
        render {
            SendScreen(pair.scope, workflow, book, nav, ShellRegistry.features) {
                SendBalances(listOf(pair.holding), pair.hash.slot, false)
            }
        }
        fun tag(name: String) = compose.onNodeWithTag("s07-$name")
        awaitTag("s07-amount")
        tag("amount").performScrollTo().performTextReplacement("100")
        tag("recipient").performScrollTo().performTextReplacement(pair.p.recipient)
        tag("add-recipient").performScrollTo().performClick()
        tag("amount-2").performScrollTo().performTextReplacement("0.000001")
        tag("recipient-2").performScrollTo().performTextReplacement(otherPayee(2))
        pair.now = SystemClock.elapsedRealtime()
        tag("preview").performScrollTo().performClick()
        awaitTag("s07-review")
        tag("token").performScrollTo().assertIsDisplayed()
        tag("token-2").performScrollTo().assertIsDisplayed()
        tag("ata-rent").performScrollTo().assertIsDisplayed()
        assertEquals(0, pair.walletCalls)
        val hold = compose.onNode(hasContentDescription("Hold to propose 100.000001 USDC to 2 recipients"))
        hold.performScrollTo().performSemanticsAction(SemanticsActions.OnLongClick)
        awaitTag("s07-receipt-ata-rent")
        assertEquals(1, pair.walletCalls)
        assertEquals(1, pair.sent)
        tag("create").assertDoesNotExist()
        compose.onNodeWithText("Recipient 2 · 0.000001 USDC").assertExists()
    }

    @Test fun contactsRejectHiddenNamesAndNeverChangeKeysThroughRename() {
        assertNotNull(book.save("Alice\u202e", f.recipient))
        assertNull(book.save("Alice", f.recipient))
        val first = book.list().single()
        assertNotNull(book.save("alice", f.scope.creator))
        assertNotNull(book.save("Other", f.recipient))
        assertNotNull(book.save("Renamed", f.scope.creator, first))
        assertNull(book.save("Renamed", first.address, first))
        assertFalse(book.remove(first))
        assertTrue(AddressBook(app, f.scope.creator).list().isEmpty())
        render { Page { Contacts(book) } }
        compose.onNodeWithText("Renamed").assertExists()
        compose.onNodeWithText("Remove").performScrollTo().performClick()
        assertEquals(first.address, book.list().single().address)
        compose.onNodeWithText("Remove recipient").performScrollTo().performClick()
        compose.onNodeWithText("No saved recipients yet.").assertExists()
        assertTrue(book.list().isEmpty())
    }

    @Test fun persistedAttemptSurvivesDeviceStoreReopeningAndCannotBeOverwritten() {
        val store = DeviceTransferJournal(app)
        val pending = PendingTransfer(f.p, f.hash.expires, f.hash.slot, f.price)
        store.update(f.p.multisig, null, pending)
        val reopened = DeviceTransferJournal(app)
        assertEquals(pending, reopened.load(f.p.multisig))
        assertNull(reopened.load(f.p.recipient))
        assertFails { store.update(f.p.multisig, null, null) }
        reopened.update(f.p.multisig, pending, null)
        assertNull(store.load(f.p.multisig))
    }
}
