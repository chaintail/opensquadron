package com.opensquadron.app.feature.links

import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.core.app.ActivityOptionsCompat
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.data.live.LiveDataConfig
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsTheme
import java.io.ByteArrayInputStream
import kotlin.test.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ProposalHandoffTest {
    @get:Rule val compose = createComposeRule()
    private val app get() = RuntimeEnvironment.getApplication()
    private val fixture = ProposalFixtures
    private val row = fixture.rows[5]
    private val link = AppLink.Proposal(row.multisig, row.index)
    private val opened = mutableListOf<String>()
    private var signed = false
    private val nav = object : ShellNavigator {
        override fun open(route: String) { opened.add(route) }
        override fun back() = error("No route should dismiss itself")
    }

    @Before fun unlock() { AppLock.Main.unlocked() }
    @After fun lock() { AppLock.Main.lockNow() }

    private fun render(dark: Boolean, body: @Composable () -> Unit) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.35f)) {
                OsTheme(darkTheme = dark) { Surface(Modifier.fillMaxSize()) { body() } }
            }
        }
    }

    private fun text(label: String) {
        val node = compose.onNodeWithText(label, useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        val layouts = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
        val layout = layouts.single()
        assertEquals(label.length, layout.getLineEnd(layout.lineCount - 1), label)
        for (line in 0 until layout.lineCount) {
            assertFalse(layout.isLineEllipsized(line), label)
            assertTrue(layout.getLineLeft(line) >= -1f && layout.getLineRight(line) <= layout.size.width + 1f &&
                layout.getLineBottom(line) <= layout.size.height + 1f, "$label · ${layout.size} · $line")
        }
    }

    private fun action(tag: String): SemanticsNodeInteraction {
        val node = compose.onNodeWithTag(tag).performScrollTo().assertIsDisplayed().assertIsEnabled()
        val geometry = node.fetchSemanticsNode()
        with(geometry.layoutInfo.density) {
            assertTrue(geometry.touchBoundsInRoot.height.toDp() >= 47.5.dp, tag)
            assertTrue(geometry.touchBoundsInRoot.width.toDp() >= 47.5.dp, tag)
        }
        return node
    }

    private fun share(memberKey: Address?, dark: Boolean) {
        val review = ProposalReview(fixture.snapshot(row), emptyList(), row.simulation)
        val otherSquad = memberKey != null
        val selected = if (otherSquad) fixture.voter else row.multisig
        val platform = shadowOf(app)
        val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.clearPrimaryClip()
        render(dark) {
            ReviewContent(review, memberKey, fixture.now, false, {}, {}, { signed = true }, selectedSquadron = selected)
        }
        if (otherSquad) {
            compose.onNodeWithTag("review-other-squadron").assertExists()
            compose.onNodeWithTag("review-Approve").assertIsEnabled()
        } else {
            compose.onNodeWithTag("review-other-squadron").assertDoesNotExist()
            compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        }
        compose.onNodeWithTag("review-share").assertIsDisplayed().performClick()
        text("Proposal #${row.index.value}")
        text("Anyone with this link can look up the public squadron address and proposal. It grants no permissions.")
        val qr = compose.onNodeWithTag("share-qr").performScrollTo().assertIsDisplayed().fetchSemanticsNode()
        val side = qr.size.width
        assertTrue(side >= 320, "QR width $side")
        assertEquals(side, qr.size.height)
        assertEquals(link, decodeQr(side, side, qrPixels(link, side), ::parseLookup))
        text(link.httpsUri())
        text("Share link")
        text("Copy link")
        assertFalse(clipboard.hasPrimaryClip())
        assertNull(platform.nextStartedActivity)
        action("share-copy").performClick()
        assertEquals(link.httpsUri(), clipboard.primaryClip?.getItemAt(0)?.text?.toString())
        text("Copied")
        assertNull(platform.nextStartedActivity)
        action("share-send").performClick()
        val chooser = assertNotNull(platform.nextStartedActivity)
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)
        val sent = assertNotNull(chooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java))
        assertEquals(Intent.ACTION_SEND, sent.action)
        assertEquals("text/plain", sent.type)
        assertEquals(setOf(Intent.EXTRA_TEXT), sent.extras?.keySet())
        assertEquals(link.httpsUri(), sent.getStringExtra(Intent.EXTRA_TEXT))
        compose.onNodeWithContentDescription("Close").performClick()
        compose.onNodeWithTag("share-url").assertDoesNotExist()
        assertFalse(signed)
    }

    @Test fun votingMemberSharesPublicUrlOnlyAfterExplicitTap() = share(fixture.voter, false)

    @Test
    @Config(qualifiers = "w320dp-h640dp-night-xhdpi")
    fun smallPhoneReadOnlyShareKeepsQrUrlAndBothActionsReachable() = share(null, true)

    private fun localSession(active: Address?, owner: Address?) = SquadronSession(
        saved = listOfNotNull(active?.let { SavedSquadron(it, "Local name", false) }),
        active = active, member = owner, endpoints = endpoints,
        config = LiveDataConfig(endpoints.primary, endpoints.secondary),
        directory = SquadronDirectory(app),
    )

    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi")
    fun pasteValidatesTheEntireUrlBeforeShowingTheUnrelatedSquadronWithoutAnAutomaticRead() {
        val session = localSession(fixture.voter, null)
        val invitation = link.copy(index = U64("18446744073709551615"))
        render(false) { OpenSquadron(session, nav) {} }
        val field = compose.onNodeWithTag("s01-watch-input")
        field.performTextInput(invitation.httpsUri() + "?vote=approve")
        action("s01-watch-open").performClick()
        compose.onNodeWithTag("lookup-proposal").assertDoesNotExist()
        field.performTextReplacement(invitation.httpsUri())
        action("s01-watch-open").performClick()
        text("Proposal #${invitation.index.value}")
        text(row.multisig.value)
        text("This is a different squadron. Your selection won’t change.")
        text("Read only. No wallet is connected.")
        text("Review proposal")
        action("lookup-change").performClick()
        assertTrue(opened.isEmpty())
        action("s01-watch-open").performClick()
        action("lookup-review").performClick()
        assertEquals(listOf("proposal/${row.multisig.value}/${invitation.index.value}"), opened)
        assertEquals(fixture.voter, session.active)
    }

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun galleryScreenshotReachesTheSameProposalThroughTheSystemPickerAndExplicitReview() {
        val session = localSession(row.multisig, fixture.voter)
        val image = Uri.parse("content://local.example/shared/screenshot.png")
        shadowOf(app.contentResolver).registerInputStream(image, ByteArrayInputStream(screenshot(link)))
        val picker = object : ActivityResultRegistryOwner {
            override val activityResultRegistry = object : ActivityResultRegistry() {
                override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I,
                    options: ActivityOptionsCompat?) {
                    assertTrue(contract is ActivityResultContracts.GetContent)
                    assertEquals("image/*", input as? String)
                    dispatchResult(requestCode, Activity.RESULT_OK, Intent().setData(image))
                }
            }
        }
        render(true) {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                OpenSquadron(session, nav) {}
            }
        }
        action("s03-add-image").performClick()
        compose.waitUntil(15_000) { compose.onAllNodesWithTag("lookup-proposal").fetchSemanticsNodes().isNotEmpty() }
        text(row.multisig.value)
        text("This is your current squadron.")
        text("Opening the proposal won’t cast a vote or request a signature.")
        assertTrue(opened.isEmpty())
        action("lookup-review").performClick()
        assertEquals(listOf("proposal/${row.multisig.value}/${row.index.value}"), opened)
    }

    @Test fun lockDiscardsTheLocalPreviewAndPreventsAStaleConfirmation() {
        val session = localSession(null, null)
        render(false) { OpenSquadron(session, nav) {} }
        compose.onNodeWithTag("s01-watch-input").performTextInput(link.httpsUri())
        action("s01-watch-open").performClick()
        text("You can review this proposal without saving the squadron.")
        compose.runOnIdle { AppLock.Main.lockNow() }
        compose.onNodeWithTag("lookup-review").assertDoesNotExist()
        compose.runOnIdle { AppLock.Main.unlocked() }
        compose.onNodeWithTag("lookup-review").assertDoesNotExist()
        assertTrue(opened.isEmpty())
    }
}
