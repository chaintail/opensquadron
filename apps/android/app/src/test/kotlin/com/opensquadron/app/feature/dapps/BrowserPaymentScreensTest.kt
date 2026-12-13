package com.opensquadron.app.feature.dapps

import android.os.SystemClock
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.opensquadron.app.feature.send.ImportedTransferPanel
import com.opensquadron.app.feature.send.Pending
import com.opensquadron.app.feature.send.PendingTransfer
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Actual consent, native request panel and completion. In-process transport, isolated wallet and bank. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class BrowserPaymentScreensTest {
    @get:Rule val compose = createComposeRule()
    private var opened: ProposalReceipt? = null

    private fun render(site: SitePaymentFixture, dark: Boolean = false) {
        val visit = site.visit
        val bank = site.bank
        site.receive(BrowserFixtures.connect)
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.35f)) {
                OsTheme(darkTheme = dark) {
                    Surface(Modifier.fillMaxSize()) {
                        Page {
                            val pending = visit.pending
                            val receipt = visit.receipt
                            when {
                                receipt != null -> WebsiteOutcome(receipt) { opened = receipt }
                                pending == null -> Unit
                                pending.action == BrowserRequest.Connect -> ConsentPanel(visit,
                                    { visit.reject(pending, BrowserIssue.Denied) },
                                    {
                                        bank.now = SystemClock.elapsedRealtime()
                                        runBlocking { site.offer() }
                                    },
                                )
                                else -> ImportedTransferPanel(site.request, bank.scope, site.rpc, site.workflow,
                                    { it == bank.scope && bank.active && site.request.current() },
                                    { visit.reject(site.call, BrowserIssue.Denied) },
                                ) { index, proposal, confirmed ->
                                    visit.submitted(site.call, site.transfer, ProposalReceipt(index, proposal, confirmed))
                                }
                            }
                        }
                    }
                }
            }
        }
        compose.onNodeWithText(site.site.host).assertExists()
        compose.onNodeWithText("Connect vault 0?").assertExists()
        assertEquals(0, bank.walletCalls)
        action("apps-consent").performClick()
        await("s07-review")
        text("Solana Mainnet · Vault 0")
        text(site.site.host)
        text(if (bank.p.mixed) "4 payments in 2 assets · one proposal" else "Total for 4 payments · 3 recipients")
        text(bank.p.vault)
        assertEquals(0, bank.walletCalls)
    }

    private fun text(label: String) {
        val node = compose.onNodeWithText(label, useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        val layouts = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        assertEquals(label, layout.layoutInput.text.text)
        assertTrue(layout.size.width > 0 && layout.size.height > 0 && layout.lineCount > 0, "$label · ${layout.size}")
        assertEquals(label.length, layout.getLineEnd(layout.lineCount - 1), label)
        // Native line rectangles are fractional pixels. View bounds are rounded to integers.
        repeat(layout.lineCount) { line ->
            val left = layout.getLineLeft(line)
            val right = layout.getLineRight(line)
            val bottom = layout.getLineBottom(line)
            assertFalse(layout.isLineEllipsized(line), "$label · line $line")
            assertTrue(left >= -1f && right <= layout.size.width + 1f && bottom <= layout.size.height + 1f,
                "$label · line $line · $left..$right by $bottom in ${layout.size}")
        }
    }

    private fun await(tag: String) = compose.waitUntil(15_000) {
        compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
    }

    private fun action(tag: String): SemanticsNodeInteraction {
        val node = compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed()
        val geometry = node.fetchSemanticsNode()
        with(geometry.layoutInfo.density) {
            assertTrue(geometry.touchBoundsInRoot.width.toDp() >= 47.5.dp, tag)
            assertTrue(geometry.touchBoundsInRoot.height.toDp() >= 47.5.dp, tag)
        }
        return node
    }

    private fun acknowledge(site: SitePaymentFixture) {
        action("s07-create").assertIsNotEnabled()
        action("s07-repeat-ack").assertIsOff().performClick().assertIsOn()
        action("s07-create").assertIsEnabled()
        action("s07-repeat-ack").performClick().assertIsOff()
        action("s07-create").assertIsNotEnabled()
        assertEquals(0, site.bank.walletCalls)
        action("s07-repeat-ack").performClick()
    }

    @Test @Config(qualifiers = "w320dp-h680dp-xhdpi")
    fun mixedRequestShowsOrderedCreditsCombinedRentAndAuthorityBeforeOneAccessibleHold() {
        val site = PairedPayments.mixed()
        render(site)
        val p = site.bank.p
        text("Asset 1 · 123456789 raw units · 9 decimals")
        text("Asset 2 · 4000001 raw units · 6 decimals")
        text("0.123456789 SOL")
        text("4.000001 USDC")
        text("Vault 0 · transfer authority")
        text("Asset 1 · 19.872464651 SOL")
        text("Asset 2 · 9007199250.740992 USDC")
        text("Paid by the vault on execution. 19.872464651 SOL remains.")
        text("Rent for 2 new accounts")
        text("Same recipient as payment 2.")
        text("0.00407856 SOL")
        text("0.007005 SOL")
        text("0.000005 SOL")
        text("0.007 SOL")
        text("1. 0.123456789 SOL")
        text("2. 1.000001 USDC")
        text("3. 2.999999 USDC")
        text("4. 0.000001 USDC")
        compose.onNodeWithTag("s07-mint-2").performScrollTo().assert(hasAnyDescendant(hasText(com.opensquadron.app.feature.send.USDC)))
        compose.onNodeWithTag("s07-source-2").performScrollTo().assert(hasAnyDescendant(hasText(p.sources.getValue(p.assets[1]))))
        for (i in p.payments.indices) {
            val suffix = if (i == 0) "" else "-${i + 1}"
            compose.onNodeWithTag("s07-payee$suffix").performScrollTo().assertIsDisplayed()
                .assert(hasAnyDescendant(hasText(p.payments[i].recipient)))
            if (i > 0) compose.onNodeWithTag("s07-token$suffix").performScrollTo().assertIsDisplayed()
                .assert(hasAnyDescendant(hasText(p.destinations[i])))
        }
        compose.onNode(hasContentDescription("Hold to propose 4 payments in 2 assets")).assertExists()
        acknowledge(site)
        action("s07-create").performSemanticsAction(SemanticsActions.OnLongClick)
        await("apps-outcome")
        text("Proposal #${p.index} created")
        assertEquals(1, site.bank.releases)
        assertEquals(1, site.bank.sent)
    }

    @Test fun mixedPendingReceiptPreservesTheUnitOfEveryPaymentAcrossRecovery() {
        val site = PairedPayments.mixed()
        val bank = site.bank
        bank.sentResult = SendResult.Failure("offline")
        runBlocking {
            site.offer()
            site.workflow.submit(site.preview(), site.request.requestHash)
        }
        val receipt = PendingTransfer.decode(assertNotNull(bank.journal).encode(), bank.p.multisig)
        site.visit.close()
        var checked = false
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.35f)) {
                OsTheme(darkTheme = true) {
                    Surface(Modifier.fillMaxSize()) { Page { Pending(receipt) { checked = true } } }
                }
            }
        }
        text("4 payments in 2 assets")
        text("Payment 1 · 0.123456789 SOL")
        text("Payment 2 · 1.000001 USDC")
        text("Payment 3 · 2.999999 USDC")
        text("Payment 4 · 0.000001 USDC")
        text("Same recipient as payment 2.")
        text("Estimated account rent on execution")
        action("s07-status").performClick()
        assertTrue(checked)
        assertEquals(1, bank.sent)
    }

    @Test fun fourSharedPaymentsNeedExplicitRepeatCheckAndOneProposalHold() {
        val site = SitePayments.web()
        render(site)
        val paymentRows = SitePayments.vector.getValue("payments").jsonArray
        for ((i, row) in paymentRows.withIndex()) {
            val amount = row.jsonObject.getValue("amount").jsonPrimitive.content
            text("${i + 1}. $amount SOL")
            val suffix = if (i == 0) "" else "-${i + 1}"
            compose.onNodeWithTag("s07-payee$suffix").performScrollTo().assertIsDisplayed()
        }
        compose.onAllNodesWithText(site.bank.p.recipient, useUnmergedTree = true).assertCountEquals(2)
        text("Same amount and recipient as payment 1.")
        text("Repeated recipient. Execution will send every listed payment, including repeats.")
        action("s07-details").performClick()
        text(site.request.requestHash)
        text("Raw amount · ${site.bank.p.totalRaw}")
        val total = SitePayments.vector.getValue("total").jsonPrimitive.content
        compose.onNode(hasContentDescription("Hold to propose $total SOL in 4 payments to 3 recipients")).assertExists()
        acknowledge(site)
        action("s07-create").performSemanticsAction(SemanticsActions.OnLongClick)
        await("apps-outcome")
        text("Proposal #${site.bank.p.index} created")
        text("The site may show an error. Creating a proposal doesn’t move funds.")
        action("apps-outcome-action").performClick()
        assertTrue(assertNotNull(opened).confirmed)
        assertEquals(1, site.bank.walletCalls)
        assertEquals(1, site.bank.sent)
        assertNull(site.visit.pending)
    }

    @Test @Config(qualifiers = "w320dp-h680dp-xhdpi")
    fun narrowDarkTokenRequestNamesOwnersAccountsRentAndUnknownConfirmation() {
        val site = SitePayments.token()
        site.bank.sentResult = SendResult.Failure("unknown")
        render(site, dark = true)
        text("Same recipient as payment 1.")
        text("Rent for 2 new accounts")
        text("1. 1 USDC")
        text("4. 0.0001 USDC")
        compose.onAllNodesWithText(site.bank.p.destination, useUnmergedTree = true).assertCountEquals(2)
        text(site.bank.p.destinations[1])
        text(site.bank.p.payments[1].recipient)
        acknowledge(site)
        action("s07-create").performSemanticsAction(SemanticsActions.OnLongClick)
        await("apps-outcome")
        text("Send confirmation pending")
        compose.onNodeWithText("Proposal #${site.bank.p.index}", substring = true).assertDoesNotExist()
        text("Confirmation is unknown. Check Send before trying again.")
        action("apps-outcome-action").performClick()
        assertFalse(assertNotNull(opened).confirmed)
        assertEquals(1, site.bank.sent)
        assertEquals("pending", site.last.getValue("payload").jsonObject.getValue("status").jsonPrimitive.content)
        assertNotNull(site.bank.journal)
    }

    @Test fun recoveredPaymentReceiptKeepsAllPositionsAndExplainsTheRepeat() {
        val site = PairedPayments.sol()
        val bank = site.bank
        bank.sentResult = SendResult.Failure("unknown")
        runBlocking {
            site.offer()
            site.workflow.submit(site.preview(), site.request.requestHash)
        }
        val receipt = PendingTransfer.decode(assertNotNull(bank.journal).encode(), bank.p.multisig)
        site.visit.close()
        var checked = false
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.35f)) {
                OsTheme(darkTheme = true) {
                    Surface(Modifier.fillMaxSize()) { Page { Pending(receipt) { checked = true } } }
                }
            }
        }
        SitePayments.vector.getValue("payments").jsonArray.forEachIndexed { index, row ->
            val amount = row.jsonObject.getValue("amount").jsonPrimitive.content
            text("Payment ${index + 1} · $amount SOL")
        }
        text("Same amount and recipient as payment 1.")
        action("s07-status").performClick()
        assertTrue(checked)
        assertEquals(1, bank.sent)
        assertEquals(1, bank.releases)
    }

    @Test fun pairedWebsiteKeysShowTableIndexPrivilegesAndOriginalPositionBeforeHold() {
        val site = PairedPayments.sol()
        render(site)
        val proof = assertNotNull(site.request.lookups)
        text("Both providers verified 3 addresses from website lookup tables. The proposal stores those addresses directly.")
        action("s07-details").performClick()
        text("Website address tables")
        proof.keys.forEach { text(it) }
        proof.positions.forEach {
            val table = proof.keys.indexOf(it.table) + 1
            text("Key ${it.position} · writable · table $table · index ${it.index}")
            compose.onNodeWithTag("s07-loaded-${it.position}").performScrollTo().assertIsDisplayed()
        }
        acknowledge(site)
        action("s07-create").performSemanticsAction(SemanticsActions.OnLongClick)
        await("apps-outcome")
        assertEquals(1, site.bank.sent)
        assertEquals(1, site.bank.releases)
    }

    @Test fun closingAnAcknowledgedReviewNotifiesTheSiteAndDropsEveryAction() {
        val site = SitePayments.web("legacy")
        render(site, dark = true)
        acknowledge(site)
        action("s07-edit").performClick()
        compose.onNodeWithTag("s07-create").assertDoesNotExist()
        compose.onNodeWithTag("s07-repeat-ack").assertDoesNotExist()
        assertNull(site.visit.pending)
        assertEquals(BrowserIssue.Denied.description, site.last.getValue("error").jsonPrimitive.content)
        assertEquals(0, site.bank.walletCalls)
        assertEquals(0, site.bank.sent)
    }
}
