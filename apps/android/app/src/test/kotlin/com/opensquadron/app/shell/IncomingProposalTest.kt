package com.opensquadron.app.shell

import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.*
import com.opensquadron.app.feature.squadrons.SquadronDirectory
import com.opensquadron.app.feature.squadrons.member
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The production shell and trusted intent adapter. Only the data source and feature contents are local. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class IncomingProposalTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val original: ProposalView = ProposalFixtures.rows[0]
    private val first: AppLink.Proposal = AppLink.Proposal(original.multisig, original.index)
    private val second: AppLink.Proposal = AppLink.Proposal(member, U64("9007199254740993"))
    private val pair: EndpointPair = EndpointPair(original.read.endpoints.first(), original.read.endpoints.last())
    private val reads = mutableListOf<ProposalTarget>()
    private var missing = false

    private val gateway = object : SignChainGateway {
        override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult {
            reads.add(ProposalTarget(multisig, index))
            if (missing) return SignReadResult.NotFound("proposal")
            val row = original.copy(multisig = multisig, index = index, pdas = ProposalViewPdas(
                Address(SquadsPda.transaction(multisig.value, index.value).pubkey),
                Address(SquadsPda.proposal(multisig.value, index.value).pubkey),
            ))
            return SignReadResult.Success(ProposalFixtures.snapshot(row))
        }
        override suspend fun prepareTransaction(action: SignFlowAction, snapshot: VerifiedProposalSnapshot, member: Address) =
            error("Opening an invitation must never prepare a transaction")
        override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long) =
            error("A public invitation has no signature")
    }

    private val home = object : Feature {
        override val route = "home"
        override val title = "Home"
        override val screenId = "local-home"
        override val placement = Placement.Tab
        @Composable override fun Screen(args: RouteArgs, nav: ShellNavigator) { Text("My squadron") }
    }

    private val detail = object : Feature {
        override val route = ProposalFeature.route
        override val title = ProposalFeature.title
        override val screenId = ProposalFeature.screenId
        override val placement = ProposalFeature.placement
        override val links = ProposalFeature.links

        @Composable override fun Screen(args: RouteArgs, nav: ShellNavigator) {
            val target = requireNotNull(ProposalTarget.parse(args["multisig"], args["index"]))
            var result by remember(target) { mutableStateOf<DetailRead?>(null) }
            LaunchedEffect(target) {
                result = loadReview(target, pair, gateway) { _, _ -> error("Expected a config proposal") }
            }
            when (val loaded = result) {
                is DetailRead.Ready -> Text(loaded.review.target.route)
                is DetailRead.Problem -> Text(loaded.message)
                null -> Unit
            }
        }
    }

    @Before fun unlock() {
        AppLock.Main.unlocked()
        SquadronDirectory(compose.activity).preferences.edit()
            .putStringSet("saved", setOf(member.value)).putString("active", member.value).commit()
    }

    @After fun clear() {
        SquadronDirectory(compose.activity).preferences.edit().clear().commit()
        AppLock.Main.lockNow()
    }

    private fun view(text: String) = Intent(Intent.ACTION_VIEW, Uri.parse(text))
    private fun cold(raw: Intent) {
        val activity = compose.activity
        val launcher = activity.intent
        try {
            activity.intent = navigationIntent(activity, raw)
            val registry = listOf(home, detail)
            compose.setContent { OsTheme { Shell(registry, BuildConfig.WEB_HOST) } }
            compose.waitForIdle()
        } finally {
            // The test harness matches lifecycle events by the original launch filter.
            activity.intent = launcher
        }
    }

    private fun warm(raw: Intent) {
        compose.runOnIdle {
            val activity = compose.activity
            val intent = navigationIntent(activity, raw)
            InstrumentationRegistry.getInstrumentation().callActivityOnNewIntent(activity, intent)
        }
        compose.waitForIdle()
    }

    private val AppLink.Proposal.target get() = ProposalTarget(multisig, index)
    private fun assertOpened(link: AppLink.Proposal) {
        compose.onNodeWithText(link.target.route).assertExists()
        assertEquals(link.target, reads.last())
        assertEquals(member, SquadronDirectory(compose.activity).session().active)
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
    }

    @Test fun coldAndWarmLinksReadTheirOwnAddressAndPreserveBackStackAndSelection() {
        cold(view(first.httpsUri()).putExtra("index", "9").putExtra("action", "vote"))
        assertOpened(first)
        compose.onNodeWithTag("shell-back").performClick()
        compose.onNodeWithText("My squadron").assertIsDisplayed()
        warm(view(second.httpsUri()))
        assertOpened(second)
        assertEquals(listOf(first.target, second.target), reads)
        compose.onNodeWithTag("shell-back").performClick()
        compose.onNodeWithText("My squadron").assertIsDisplayed()
        warm(view(first.appUri))
        assertOpened(first)
        assertEquals(listOf(first.target, second.target, first.target), reads)
    }

    @Test fun onlyLatestValidatedDestinationOpensOnceAfterUnlock() {
        AppLock.Main.lockNow()
        cold(view(first.httpsUri()))
        warm(view(second.httpsUri()))
        assertTrue(reads.isEmpty())
        compose.onNodeWithTag("s10").assertDoesNotExist()
        compose.runOnIdle { AppLock.Main.unlocked() }
        assertOpened(second)
        compose.onNodeWithTag("shell-back").performClick()
        compose.runOnIdle { AppLock.Main.lockNow() }
        compose.runOnIdle { AppLock.Main.unlocked() }
        compose.onNodeWithText("My squadron").assertIsDisplayed()
        assertEquals(listOf(second.target), reads)
    }

    @Test fun invalidColdOrWarmLinksAndHistoryCannotTriggerReadsOrResurrectAnOlderTap() {
        cold(view(first.httpsUri() + "?action=approve"))
        compose.onNodeWithTag("shell-bad-link").assertIsDisplayed()
        compose.onNodeWithText("Dismiss").performClick()
        warm(view(second.httpsUri()).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        compose.onNodeWithTag("shell-bad-link").assertDoesNotExist()
        compose.runOnIdle { AppLock.Main.lockNow() }
        warm(view(first.httpsUri()))
        warm(view(second.httpsUri().replace(BuildConfig.WEB_HOST, "wrong.example")))
        compose.runOnIdle { AppLock.Main.unlocked() }
        compose.onNodeWithTag("shell-bad-link").assertIsDisplayed()
        compose.onNodeWithText("My squadron").assertIsDisplayed()
        assertTrue(reads.isEmpty())
    }

    @Test fun missingIndexReportsAnErrorWithoutSubstitutingAnotherProposal() {
        missing = true
        cold(view(first.httpsUri()))
        compose.onNodeWithText("Proposal not found. Check the link and squadron.").assertExists()
        assertEquals(listOf(first.target), reads)
        compose.onNodeWithTag("shell-back").performClick()
        missing = false
        warm(view(first.httpsUri()))
        assertOpened(first)
        assertEquals(listOf(first.target, first.target), reads)
    }
}
