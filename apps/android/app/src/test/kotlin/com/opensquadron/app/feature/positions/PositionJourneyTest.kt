package com.opensquadron.app.feature.positions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.Density
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.U64
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class PositionJourneyTest {
    @get:Rule val compose = createComposeRule()
    private val routes = mutableListOf<String>()
    private val nav = object : ShellNavigator {
        override fun open(route: String) { routes += route }
        override fun back() = Unit
    }

    private fun tag(name: String) = compose.onNodeWithTag("s19-$name")
    private fun await(name: String) {
        compose.waitUntil(15_000) { compose.onAllNodesWithTag("s19-$name").fetchSemanticsNodes().isNotEmpty() }
    }
    private fun render(f: PositionBank, dark: Boolean = false) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.3f)) {
                OsTheme(darkTheme = dark) {
                    Surface(Modifier.fillMaxSize()) { PositionPage(f.workflow, nav, {}, null) }
                }
            }
        }
    }

    @Test fun darkPhoneFullCloseBindsOneAccessibleHoldToTheVerifiedProposal() {
        val f = PositionBank(1)
        runBlocking { f.prepare() }
        render(f, dark = true)
        await("exposure")
        tag("close-${f.packet.contract.position}").performScrollTo().assertIsDisplayed().performClick()
        await("preview")
        tag("limit").performScrollTo().assertIsDisplayed()
        tag("preview").performScrollTo().performClick()
        await("create")
        tag("details").performScrollTo().performClick()
        compose.onNodeWithText("Request escrow").performScrollTo().assertIsDisplayed()
        tag("cost").performScrollTo().assertIsDisplayed()
        assertEquals(0, f.calls)
        val label = "Hold to propose ${f.packet.plan.title} · ${f.packet.plan.notional.units()} USD"
        compose.onNode(hasContentDescription(label)).performScrollTo().assertIsDisplayed()
            .performSemanticsAction(SemanticsActions.OnLongClick)
        await("created")
        tag("create").assertDoesNotExist()
        tag("created").performScrollTo().performClick()
        assertEquals(1, f.calls)
        assertEquals(1, f.sent)
        assertEquals(listOf(ProposalTarget(f.scope.multisig, U64(f.packet.index)).route), routes)
    }

    @Test fun lightPhoneShowsScenarioAndAllowsEditsBeforeASeparateHold() {
        val f = PositionBank()
        runBlocking { f.prepare() }
        render(f)
        await("exposure")
        compose.onNodeWithText("SOL hedge").performScrollTo().performClick()
        await("preview")
        tag("scenario").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("+20%").performScrollTo().performClick()
        tag("margin").performScrollTo().assertIsDisplayed()
        tag("preview").performScrollTo().performClick()
        await("create")
        compose.onNodeWithText("Edit proposal").performScrollTo().assertIsDisplayed().performClick()
        await("preview")
        tag("create").assertDoesNotExist()
        compose.onNodeWithText("25%").performScrollTo().performClick()
        tag("ratio").performScrollTo().assertIsDisplayed().assertTextEquals("25%")
        compose.onNode(hasContentDescription("Decrease target leverage by 0.5 times")).performScrollTo().performClick()
        val control = tag("target-leverage").performScrollTo().assertIsDisplayed().assertTextEquals("1.5×")
        assertTrue(control.fetchSemanticsNode().boundsInRoot.width >= 144f) // 72dp at xhdpi
        assertEquals(0, f.calls)
    }

    @Test fun staleFeedsAndNoInitiatePermissionProvideRecoveryInsteadOfAHold() {
        val f = PositionBank(0)
        runBlocking { f.prepare() }
        f.now += 90_000
        f.store[f.scope.multisig.value] = f.base.roster(false, 2)
        render(f, dark = true)
        await("exposure")
        compose.onNodeWithText(NO_PROPOSER).performScrollTo().assertIsDisplayed()
        tag("close-${f.packet.contract.position}").performScrollTo().performClick()
        tag("back").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(MARK_STALE).performScrollTo().assertIsDisplayed()
        tag("create").assertDoesNotExist()
        tag("preview").assertDoesNotExist()
        tag("refresh-review").assertDoesNotExist()
        assertEquals(0, f.calls)
    }

    @Test fun restartChecksTheSavedSignatureAndNeverRepeatsTheWalletHandoff() {
        val f = PositionBank(0)
        f.sendError = true
        runBlocking { f.workflow.submit(f.preview()) }
        assertNotNull(f.journal?.signature)
        f.store.putAll(f.settled())
        render(f)
        await("created")
        tag("created").performScrollTo().assertIsDisplayed()
        assertEquals(null, f.journal)
        assertEquals(1, f.calls)
        assertEquals(1, f.sent)
    }
}
