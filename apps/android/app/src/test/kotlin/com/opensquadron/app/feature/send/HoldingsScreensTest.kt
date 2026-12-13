package com.opensquadron.app.feature.send

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.home.TreasuryBody
import com.opensquadron.app.feature.home.TreasuryReads
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class HoldingsScreensTest {
    @get:Rule val compose = createComposeRule()
    private var route by mutableStateOf<String?>(null)
    private val nav = object : ShellNavigator {
        override fun open(route: String) { this@HoldingsScreensTest.route = route }
        override fun back() { route = null }
    }
    private val row = "s06-row-$USDC"
    private fun tag(name: String) = compose.onNodeWithTag(name)
    private fun click(name: String) = tag(name).performScrollTo().assertIsDisplayed().performClick()
    private fun await(name: String) = compose.waitUntil(10_000) {
        compose.onAllNodesWithTag(name).fetchSemanticsNodes().isNotEmpty()
    }
    private fun render(dark: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent {
            OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { content() } }
        }
    }

    @Test fun assetsToManualSendUsesFourForMaxAndVerifiesTwoUntilReview() {
        // Reuse the existing simulator with a public fixture actor. All reads still cross both
        // synthetic byte providers. No signing key is initialized and no wallet action is used.
        val f = HoldingsFixture(creator = Address(Base58.encode(ByteArray(32) { 23 })))
        val bank = TransferFixture(f.token, "2000000", vectorActor = f.creator, tokenBalance = 4_000_000)
        bank.rows.forEach { (key, info) ->
            val account = requireNotNull(info)
            f.rows[key] = HoldingsFixture.Row(account.owner.value, account.bytes(), account.lamports().toLong())
        }
        f.hints.getOrPut(f.program) { mutableListOf() }.add(f.ata)
        f.add(f.other, 8_000_000)
        f.slot = { maxOf(12_000L, it.floor ?: 0L) }
        val rpc = object : TransferRpc by bank {
            override val pair = f.pair
            override suspend fun mainnet() = f.rpc.mainnet()
            override suspend fun verified(addresses: List<String>, minSlot: Long) = f.rpc.verified(addresses, minSlot)
        }
        val workflow = TransferWorkflow(rpc, TransferWallet { _, _, _ -> error("Unexpected wallet") },
            bank, bank, { it == f.scope })
        val book = AddressBook(RuntimeEnvironment.getApplication(), f.multisig)
        val identity = runBlocking { f.identity() }
        val assets = runBlocking { f.assets() }
        val expected = SendFeature.routeTo(f.multisig, 0)
        render {
            if (route == null) TreasuryBody(true, identity, f.creator, TreasuryReads(), assets, false, 0,
                null, listOf(0), 0, {}, nav, ShellRegistry.features, {})
            else if (route == expected) SendScreen(f.scope, workflow, book, nav, ShellRegistry.features) { f.balances() }
        }
        tag("$row-amount").performScrollTo().assertTextEquals("12 USDC")
        tag("$row-associated").performScrollTo().assertIsDisplayed().assertTextEquals("Available in associated account · 4 USDC")
        tag("$row-separate").performScrollTo().assertTextEquals("Separate accounts · 8 USDC")
        click("$row-details")
        for (address in listOf(USDC, f.ata, f.other)) compose.onNodeWithText(address).performScrollTo().assertIsDisplayed()
        click("s06-send")
        assertEquals(expected, route)
        await("s07-asset")
        click("s07-asset")
        val choice = "s07-asset-$USDC"
        await(choice)
        tag(choice).performScrollTo().assertIsDisplayed().performSemanticsAction(SemanticsActions.OnClick)
        compose.waitUntil(10_000) { compose.onAllNodesWithTag(choice).fetchSemanticsNodes().isEmpty() }
        tag("s07-available").assertTextEquals("Available · 4 USDC")
        tag("s07-held").assertTextEquals("Total held · 12 USDC")
        tag("s07-held-separate").assertTextEquals("Separate accounts · 8 USDC")
        tag("s07-partial").assertDoesNotExist()
        click("s07-held-details")
        compose.onNodeWithText(f.ata).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(f.other).performScrollTo().assertIsDisplayed()
        click("s07-held-details")
        click("s07-quick-max")
        tag("s07-amount").assertTextContains("4")
        tag("s07-recipient").performScrollTo().performTextReplacement(f.recipient.value)
        tag("s07-amount").performScrollTo().performTextReplacement("4.000001")
        click("s07-preview")
        tag("s07-input-problem").assertExists()
        assertEquals(0, bank.simulations)
        tag("s07-amount").performScrollTo().performTextReplacement("2")
        click("s07-preview")
        await("s07-review")
        compose.onNode(hasText("2 USDC") and hasAnyAncestor(hasTestTag("s07-review"))).performScrollTo().assertIsDisplayed()
        tag("s07-sim-tag").performScrollTo().assertIsDisplayed()
        click("s07-details")
        compose.onNodeWithText(f.ata).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(f.other).assertDoesNotExist()
        assertEquals(2, bank.simulations)
        click("s07-edit")
        f.rows.getValue(f.ata).bytes[108] = 2
        click("s07-refresh")
        await("s07-unavailable-$USDC-limit")
        tag("s07-held").assertDoesNotExist()
        assertEquals("", tag("s07-amount").fetchSemanticsNode().config[SemanticsProperties.EditableText].text)
        tag("s07-unavailable-$USDC-limit").assertTextEquals("The associated account is frozen.")
        assertEquals(0, bank.walletCalls + bank.sent)
        assertNull(bank.journal)
    }

    @Test fun watchingStillShowsFrozenSiblingsAndStaleSelectionsLoseAllAvailability() {
        val f = HoldingsFixture(native = 0)
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000, frozen = true)
        val identity = runBlocking { f.identity() }
        val assets = runBlocking { f.assets() }
        var member by mutableStateOf<Address?>(f.creator)
        var index by mutableIntStateOf(0)
        var read by mutableStateOf<BalanceRead>(assets)
        render(dark = true) {
            TreasuryBody(true, identity, member, TreasuryReads(), read, false, 0, null, listOf(0, 1),
                index, {}, nav, ShellRegistry.features, {})
        }
        tag("s06-send").assertExists()
        tag("$row-frozen").performScrollTo().assertTextEquals("8 USDC frozen in separate accounts")
        compose.runOnIdle { member = null }
        tag("s06-send").assertDoesNotExist()
        tag("$row-associated").assertTextEquals("Associated account · 4 USDC")
        click("$row-details")
        compose.onNodeWithText(f.other).performScrollTo().assertIsDisplayed()
        compose.runOnIdle { member = f.creator; index = 1 }
        tag("s06-send").assertDoesNotExist()
        tag("$row-associated").assertDoesNotExist()
        compose.onNodeWithText(f.other).assertDoesNotExist()
        compose.runOnIdle { index = 0; read = BalanceRead.Mismatch }
        tag("s06-send").assertDoesNotExist()
        tag("$row-associated").assertDoesNotExist()
    }

    @Test fun onlySeparateKeepsTheAddressVisibleAndOffersNoPaymentAction() {
        val f = HoldingsFixture(native = 0)
        f.add(f.other, 8_000_000)
        val identity = runBlocking { f.identity() }
        val assets = runBlocking { f.assets() }
        val balances = runBlocking { f.balances() }
        val book = AddressBook(RuntimeEnvironment.getApplication(), f.multisig)
        var manual by mutableStateOf(false)
        render {
            if (!manual) TreasuryBody(true, identity, f.creator, TreasuryReads(), assets, false, 0,
                null, listOf(0), 0, {}, nav, ShellRegistry.features, {})
            else Page {
                SendForm(f.scope, balances, balances.assets.single(), SendFields(), book, emptyList(), null,
                    { error("Unexpected edit") }, {}, { error("Unexpected preview") })
            }
        }
        tag("s06-send").assertDoesNotExist()
        tag("$row-limit").performScrollTo().assertTextContains("No associated account.", substring = true)
        compose.runOnIdle { manual = true }
        val unavailable = "s07-unavailable-$USDC"
        tag("$unavailable-limit").performScrollTo().assertTextContains("No associated account.", substring = true)
        tag("s07-preview").assertDoesNotExist()
        tag("s07-asset").assertDoesNotExist()
        tag("s07-amount").assertDoesNotExist()
        click("$unavailable-details")
        for (key in listOf(f.ata, f.other, USDC)) compose.onNodeWithText(key).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("private", substring = true).assertDoesNotExist()
    }

    @Test fun ordinaryHoldingKeepsTheFastCaseCompact() {
        val f = HoldingsFixture()
        f.add(f.ata, 4_000_000)
        val identity = runBlocking { f.identity() }
        val assets = runBlocking { f.assets() }
        render {
            TreasuryBody(true, identity, f.creator, TreasuryReads(), assets, false, 0,
                null, listOf(0), 0, {}, nav, ShellRegistry.features, {})
        }
        tag("$row-amount").assertTextEquals("4 USDC")
        for (suffix in listOf("separate", "associated", "limit", "frozen")) tag("$row-$suffix").assertDoesNotExist()
        click("$row-details")
        compose.onNodeWithText(f.ata).performScrollTo().assertIsDisplayed()
    }
}
