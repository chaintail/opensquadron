package com.opensquadron.app.feature.squadrons

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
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
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.connect.WalletChoices
import com.opensquadron.app.feature.seeker.SeekerHelp
import com.opensquadron.app.feature.seeker.SeekerSetup
import com.opensquadron.app.feature.notifications.AlertEvent
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.settings.EndpointPanel
import com.opensquadron.app.feature.settings.ProbeResult
import com.opensquadron.app.shell.Shell
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.WalletApp
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.After
import org.junit.AfterClass
import org.junit.Before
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
class SquadronScreensTest {
    @get:Rule val compose = createComposeRule()

    private val app get() = RuntimeEnvironment.getApplication()
    private val identity = SquadronIdentity(multisig, 1, listOf(member), 600, null, 381245117)

    @Before
    fun setUp() {
        AppLock.Main.unlocked()
        SquadronDirectory(app).preferences.edit().clear().commit()
    }

    @After
    fun finish() {
        AppLock.Main.lockNow()
    }

    @Test
    fun fiveTabsKeepAllOfTheAccountActionsReachable() {
        val features = ShellRegistry.features
        val tabs = com.opensquadron.app.shell.ShellLayout(features).tabs.map { it.route }
        assertEquals(listOf("home", "assets", "proposals", "apps", "more"), tabs)
        val groups = com.opensquadron.app.feature.more.moreGroups(features, current = "Operations", member = "1234")
        val links = groups.flatMap { it.entries }.map { it.route }
        assertTrue(links.containsAll(listOf("squadrons", "addressbook", "connect", "notifications", "settings")))
        assertEquals(links.distinct(), links)
        assertTrue(links.all { link -> features.any { it.route == link } })
        renderShell()
        compose.onNodeWithTag("shell-tab-more").performClick()
        compose.onNodeWithTag("more-connect").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("more-squadrons").performScrollTo().performClick()
        compose.onNodeWithTag("s03-empty").assertIsDisplayed()
    }

    @Test
    fun connectedMemberCanStartCreationFromWelcome() {
        var launched = false
        compose.setContent {
            Frame { Page { Welcome(member, {}, {}, {}, { launched = true }) } }
        }
        compose.onNodeWithTag("s03-create").performScrollTo().performClick()
        compose.runOnIdle { assertTrue(launched) }
    }

    @Test
    fun registrationAndInvalidAddressRecovery() {
        renderShell()
        compose.onNodeWithTag("s03-empty").assertIsDisplayed()
        capture("s03-390-welcome")
        compose.onNodeWithTag("s03-add").performClick()
        compose.onNodeWithTag("s01-watch-input").performTextInput("not an address")
        compose.onNodeWithTag("s01-watch-input").performImeAction()
        compose.onNodeWithText("Enter a Solana address or an OpenSquadron link.").assertIsDisplayed()
        compose.onNodeWithTag("s01-watch-open").performClick()
        compose.onNodeWithTag("s03-preview").assertDoesNotExist()
        compose.onNodeWithText("Cancel").performScrollTo().performClick()
        compose.onNodeWithTag("s03-wallet").performClick()
        compose.onNodeWithTag("s01-watch").performScrollTo().assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "w360dp-h915dp-night-xhdpi")
    fun seekerFirstAndWalletLabelsDoNotDecideIdentity() {
        val seeker = WalletApp(WalletApp.SEED_VAULT_PACKAGE, WalletApp.SEED_VAULT_WALLET, true)
        val other = WalletApp("example.download", WalletApp.SEED_VAULT_WALLET, false)
        var selected: WalletApp? = null
        compose.setContent {
            val base = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale = 1.3f)) {
                Frame {
                    Page {
                        Heading("Connect a wallet")
                        WalletChoices(listOf(other, seeker), null, {}, phone = true) { selected = it }
                    }
                }
            }
        }
        compose.onNodeWithText("Seeker").assertIsDisplayed()
        val top = compose.onNodeWithTag("s01-wallet-${WalletApp.SEED_VAULT_PACKAGE}")
        val bottom = compose.onNodeWithTag("s01-wallet-example.download")
        assertTrue(top.fetchSemanticsNode().boundsInRoot.top < bottom.fetchSemanticsNode().boundsInRoot.top)
        top.performClick()
        assertEquals(seeker, selected)
        capture("s01-360-night-seeker-scale130")
    }

    @Test
    @Config(qualifiers = "w390dp-h844dp-xhdpi")
    fun seekerSetupIsOnlyGuidanceAndRefreshDoesNotAuthorize() {
        var refreshes = 0
        compose.setContent {
            Frame { Page { SeekerSetup(SeekerHelp.Setup) { refreshes++ } } }
        }
        compose.onNodeWithText("Seeker").assertIsDisplayed()
        compose.onNodeWithTag("seeker-settings").assertIsDisplayed()
        capture("s01-390-seeker-setup")
        compose.onNodeWithTag("seeker-refresh").performScrollTo().performClick()
        assertEquals(1, refreshes)
    }

    @Test
    fun onlyTheChosenWalletIsShownWhileAnAssociationIsPending() {
        val wallet = WalletApp("app.selected", "Example", false)
        var cancelled = false
        compose.setContent {
            Frame { Page {
                WalletChoices(listOf(wallet), wallet, {}, phone = false, cancel = { cancelled = true }) {
                    error("Should not connect twice")
                }
            } }
        }
        compose.onNodeWithTag("s01-wallet-app.selected").assertDoesNotExist()
        compose.onNodeWithTag("s01-cancel-wallet").performClick()
        assertTrue(cancelled)
    }

    @Test
    fun lookalikeOnOrdinaryPhoneDoesNotGetSeekerMark() {
        val app = WalletApp("example.download", WalletApp.SEED_VAULT_WALLET, false)
        compose.setContent {
            Frame { Page { WalletChoices(listOf(app), null, {}, phone = false) {} } }
        }
        compose.onNodeWithTag("seeker-mark").assertDoesNotExist()
        compose.onNodeWithText("Check the package", substring = true).assertIsDisplayed()
    }

    @Test
    fun preventsOpenOnMismatchAndStartsFreshReadOnRetry() {
        var reads = 0
        var selected: SquadronIdentity? = null
        compose.setContent {
            Frame {
                SquadronPreview(multisig, null, false, verify = {
                    if (reads++ == 0) IdentityRead.Mismatch else IdentityRead.Verified(identity)
                }, endpointsKey = endpoints, onSettings = {}, onClose = {}, onOpen = { selected = it })
            }
        }
        compose.onNodeWithText(STOP).assertIsDisplayed()
        compose.onNodeWithTag("s03-preview-add").assertDoesNotExist()
        capture("s03-390-mismatch")
        compose.onNodeWithText("Try again").performClick()
        compose.onNodeWithTag("s03-preview-add").performScrollTo().performClick()
        assertEquals(identity, selected)
        assertEquals(2, reads)
    }

    @Test
    @Config(qualifiers = "w1280dp-h900dp-xhdpi")
    fun editRequiresSuccessfulProbeOfTheExactCurrentDraft() {
        var saved: ProbeResult? = null
        compose.setContent {
            Frame {
                Page {
                    EndpointPanel(endpoints, { saved = it }) { ProbeResult(it, listOf(5, 8), slot = 200) }
                }
            }
        }
        compose.onNodeWithTag("s02-rpc-1").performClick()
        val field = compose.onNodeWithTag("s02-edit-url-1")
        field.performTextInput("https://one.beta.example")
        compose.onNodeWithTag("s02-rpc-test").assertIsNotEnabled()
        field.performTextReplacement("https://foo.one.example")
        compose.onNodeWithTag("s02-rpc-test").performClick()
        val save = compose.onNodeWithTag("s02-edit-save")
        save.assertIsEnabled()
        compose.onNodeWithText("New · foo.one.example · 5 ms").assertIsDisplayed()
        capture("s02-1280-tested")
        field.performTextReplacement("https://foo.one.example/another")
        save.assertIsNotEnabled()
        assertNull(saved)
        compose.onNodeWithTag("s02-rpc-test").performClick()
        save.performClick()
        assertEquals("https://foo.one.example/another", assertNotNull(saved).tested.primary)
    }

    @Test
    @Config(qualifiers = "w320dp-h800dp-night-xhdpi")
    fun settingsOpensNotificationManagement() {
        renderShell()
        compose.onNodeWithTag("s03-settings").performScrollTo().performClick()
        compose.onNodeWithTag("s02-notifications").performScrollTo().performClick()
        compose.onNodeWithTag("s26-local").assertIsDisplayed()
        compose.onNodeWithTag("s26-system").assertIsDisplayed()
        capture("s26-320-night")
        compose.onNodeWithTag("s26-local").performClick()
        val approval = compose.onNodeWithTag("s26-event-approval")
        approval.performScrollTo().performClick()
        assertFalse(AlertEvent.Approval in LocalAlerts(app).events)
        approval.performClick()
        assertTrue(AlertEvent.Approval in LocalAlerts(app).events)
        compose.onNodeWithTag("s26-local").performScrollTo().performClick()
        approval.assertDoesNotExist()
        assertFalse(LocalAlerts(app).enabled)
    }

    @Test
    fun archiveClearsSelectionAndChangedProvidersInvalidatePreview() {
        val store = SquadronDirectory(app)
        assertFalse(store.open(identity, endpoints))
        assertTrue(store.open(identity, store.endpoints()))
        assertTrue(store.open(identity, store.endpoints()))
        store.rename(multisig, "Family")
        val recovered = SquadronDirectory(app).session()
        assertEquals(multisig, recovered.active)
        assertEquals("Family", recovered.saved.single().title)
        store.archive(multisig, true)
        assertNull(store.session().active)
        assertTrue(store.session().saved.single().archived)
        store.archive(multisig, false)
        assertNull(store.session().active)
        assertFalse(store.session().saved.single().archived)
    }

    private fun renderShell() {
        compose.setContent {
            Frame { Shell(ShellRegistry.features, "opensquadron.app") }
        }
    }

    @Composable
    private fun Frame(content: @Composable () -> Unit) {
        OsTheme(dynamicColor = false) {
            Surface(Modifier.fillMaxSize()) { content() }
        }
    }

    private fun capture(name: String) {
        val file = File("build/roborazzi/access", "$name.png")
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
