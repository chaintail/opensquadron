package com.opensquadron.app.feature.home

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.feature.assets.AssetsFeature
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.open.OpenFeature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.Rounding
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import opensquadron.chaincore.model.Address
import org.junit.AfterClass
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class TreasuryScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = TreasuryFixture()
    private val routes = mutableListOf<String>()
    private val selection = mutableListOf<Int?>()
    private val nav = object : ShellNavigator {
        override fun open(route: String) { routes += route }
        override fun back() = Unit
    }

    private fun render(
        assets: Boolean = false,
        wallet: Address? = f.identity.voters.first { it !in f.proposals[5].approved },
        reads: TreasuryReads = f.reads,
        balances: BalanceRead = f.verified,
        selected: Int? = null,
        dark: Boolean = false,
        scale: Float = 1f,
    ) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                OsTheme(darkTheme = dark) {
                    Surface(Modifier.fillMaxSize()) {
                        TreasuryBody(
                            assets, f.identity, wallet, reads, balances, false, f.now,
                            if (reads.overview == null) null else "portfolio.example",
                            listOf(0, 1), selected, { selection.add(it) }, nav,
                            listOf(HomeFeature, AssetsFeature, OpenFeature), {},
                        )
                    }
                }
            }
        }
    }

    @Test
    fun registeredLinksHaveAnExplicitEntryAndDoNotSwitchOnArrival() {
        val address = f.identity.address
        val registry = ShellRegistry.features
        assertTrue(HomeFeature in registry && AssetsFeature in registry && OpenFeature in registry)
        assertEquals("open/${address.value}", AppLinks.resolveRoute(AppLink.Squadron(address), registry))
        assertTrue(selection.isEmpty())
    }

    @Test fun sparsePreviewNeverClaimsAnEmptyQueue() {
        val sample = f.reads.copy(proposals = com.opensquadron.app.data.api.RepositoryResult.Success(emptyList()),
            queueComplete = false)
        render(reads = sample)
        compose.onNodeWithTag("s05-partial").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s05-empty").assertDoesNotExist()
    }

    @Test fun aCompleteEmptyPreviewMaySayThereAreNoPendingProposals() {
        val sample = f.reads.copy(proposals = com.opensquadron.app.data.api.RepositoryResult.Success(emptyList()),
            queueComplete = true)
        render(reads = sample)
        compose.onNodeWithTag("s05-empty").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s05-partial").assertDoesNotExist()
    }

    @Test fun homeQueueIncludesBothPaymentsAndTheLastLamport() {
        val web = com.opensquadron.app.feature.sign.WebPayments("sol")
        val row = f.proposals[5].copy(actions = web.actions)
        val result = com.opensquadron.app.data.api.RepositoryResult.Success(listOf(row))
        render(reads = f.reads.copy(proposals = result))
        compose.onNodeWithText("Send to 2 addresses", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("2.001000001\u00A0SOL total", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("s05-needs-row-6").performClick()
        compose.onNodeWithText("1. 0.000000001 SOL to account", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("2. 2.001 SOL to account", useUnmergedTree = true).assertExists()
    }

    @Test
    fun phoneShowsActionAndValueAndNavigatesToAssets() {
        render()
        compose.onNodeWithText(Fmt.usd(f.overview.navUsd.value, Rounding.HalfEven)).assertIsDisplayed()
        compose.onNodeWithTag("s05-needs-row-6").assertIsDisplayed()
        capture("home-phone")
        compose.onNodeWithTag("s05-needs-row-6").performClick()
        compose.onNodeWithText("Created by", substring = true, useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("s05-assets").performScrollTo().performClick()
        assertEquals(listOf("assets"), routes)
    }

    @Test
    fun receiveCopiesTheVaultAddressInsteadOfTheSquadronOrMint() {
        render(assets = true, dark = true)
        compose.onNodeWithTag("s06-row-SOL-amount").assertIsDisplayed()
        capture("assets-night")
        compose.onNodeWithTag("s06-receive").performClick()
        compose.onNodeWithTag("s06-vault-1").performScrollTo().performClick()
        val address = vaultAddress(f.identity.address, 1)
        compose.onNodeWithText(address.value).assertIsDisplayed()
        compose.onNodeWithTag("s06-receive-qr").assertIsDisplayed()
        compose.onNode(hasAnyAncestor(hasTestTag("s06-receive-copy")) and hasContentDescription("Copy")).performClick()
        val clipboard = RuntimeEnvironment.getApplication().getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        assertEquals(address.value, clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        assertTrue(selection.isEmpty())
    }

    @Test
    @Config(qualifiers = "w320dp-h800dp-xhdpi")
    fun observerSeesAnExactFallbackAndCanUseTheKeyboardToSelectAVault() {
        render(wallet = null, reads = TreasuryReads(proposals = f.reads.proposals), scale = 1.3f)
        compose.onNodeWithText("7 SOL").assertIsDisplayed()
        compose.onNodeWithText("Needs you").assertDoesNotExist()
        compose.onNodeWithTag("s05-vault-select").performClick()
        val input = compose.onNodeWithTag("s05-vault-number")
        input.performScrollTo().performTextInput("256")
        compose.onNodeWithTag("s05-vault-use").assertIsNotEnabled()
        input.performTextReplacement("255")
        input.performImeAction()
        assertEquals(listOf<Int?>(255), selection)
    }

    @Test
    @Config(qualifiers = "w1280dp-h800dp-mdpi")
    fun desktopPartialReadsKeepBalancesAndWithholdMisleadingTotals() {
        render(assets = true, balances = f.verified.copy(incompleteVaults = setOf(0)))
        compose.onNodeWithText("7 SOL").assertIsDisplayed()
        compose.onNodeWithText("Vault total", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Token balances may be incomplete", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("s06-send").assertDoesNotExist()
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/treasury", "$name.png")
        file.parentFile.mkdirs()
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(file.path)
        assertTrue(file.length() > 1000L)
    }

    companion object {
        private var recording: String? = null
        private var verifying: String? = null

        @JvmStatic @BeforeClass fun enableRecording() {
            recording = System.setProperty("roborazzi.test.record", "true")
            verifying = System.setProperty("roborazzi.test.verify", "false")
        }

        @JvmStatic @AfterClass fun restore() {
            if (recording == null) System.clearProperty("roborazzi.test.record")
            else System.setProperty("roborazzi.test.record", recording!!)
            if (verifying == null) System.clearProperty("roborazzi.test.verify")
            else System.setProperty("roborazzi.test.verify", verifying!!)
        }
    }
}
