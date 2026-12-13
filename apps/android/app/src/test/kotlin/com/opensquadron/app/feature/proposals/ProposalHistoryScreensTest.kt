package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.U64
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w360dp-h800dp-xhdpi")
class ProposalHistoryScreensTest {
    @get:Rule val compose = createComposeRule()
    private val f = InboxHarness()
    private val list get() = compose.onNodeWithTag("proposal-list")

    @Test fun emptyNewestWindowRetryOlderVoteAndRefreshLatestAreEndToEnd() {
        f.h.number("3")
        f.h.pair("1", executed = false)
        val first = runBlocking { f.page() }
        val older = runBlocking { f.page(first.next) }
        var fail = true
        var opened: ProposalTarget? = null
        f.response = { _, cursor ->
            if (cursor == null) RepositoryResult.Success(first)
            else if (fail) {
                fail = false
                RepositoryResult.Unavailable("offline")
            } else RepositoryResult.Success(older)
        }
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    ProposalInbox(f.key, f.owner, f.endpoints, f.graph, true, {}, { opened = it })
                }
            }
        }
        compose.onNodeWithTag("proposal-partial").assertExists()
        compose.onNodeWithText("Nothing needs you").assertDoesNotExist()
        compose.onNodeWithText("Needs you 0").assertDoesNotExist()
        list.performScrollToNode(hasTestTag("proposal-earlier"))
        compose.onNodeWithTag("proposal-earlier").performClick()
        list.performScrollToNode(hasText("Retry earlier proposals"))
        compose.onNodeWithTag("proposal-earlier").performClick()
        list.performScrollToNode(hasTestTag("proposal-1"))
        compose.onNodeWithTag("proposal-1").performClick()
        assertEquals(ProposalTarget(f.key, U64("1")), opened)
        list.performScrollToIndex(0)
        compose.onNodeWithText("Needs you 1").assertExists()
        compose.onNodeWithTag("proposal-partial").assertDoesNotExist()
        compose.onNodeWithText("Refresh latest").performClick()
        compose.onNodeWithTag("proposal-partial").assertExists()
        compose.onNodeWithTag("proposal-1").assertDoesNotExist()
        assertEquals(listOf(null, "1", "1", null), f.requested.map { it?.next?.value })
    }

    @Test fun switchingMemberWhilePagingCancelsTheOldReadAndClearsThePreviousRows() {
        f.h.number("3")
        f.h.pair("3", executed = false)
        f.h.pair("1", executed = false)
        val first = runBlocking { f.page() }
        val older = runBlocking { f.page(first.next) }
        var member by mutableStateOf<Address?>(f.owner)
        var cancelled = false
        f.response = { _, cursor ->
            when {
                member == null -> RepositoryResult.Unavailable("offline")
                cursor == null -> RepositoryResult.Success(first)
                else -> try { awaitCancellation() } catch (_: CancellationException) {
                    cancelled = true
                    RepositoryResult.Success(older)
                }
            }
        }
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    ProposalInbox(f.key, member, f.endpoints, f.graph, true, {}, {})
                }
            }
        }
        list.performScrollToNode(hasTestTag("proposal-3"))
        list.performScrollToNode(hasTestTag("proposal-earlier"))
        compose.onNodeWithTag("proposal-earlier").performClick()
        compose.runOnIdle {
            assertEquals("1", f.requested.last()?.next?.value)
            member = null
        }
        compose.onNodeWithTag("queue-problem").assertExists()
        compose.onNodeWithTag("proposal-3").assertDoesNotExist()
        compose.onNodeWithTag("proposal-1").assertDoesNotExist()
        compose.onNodeWithTag("proposal-earlier").assertDoesNotExist()
        assertTrue(cancelled)
    }

    @Test fun aStaleSettingsPetitionOpensCancellationButNeverExecution() {
        val fixture = ProposalFixtures
        val starter = fixture.squad.members.first { it.key != fixture.voter && it.vote }.key
        val proposal = fixture.rows[4].copy(stale = true, kind = ProposalViewKind.V_config,
            cancelled = listOf(starter), executableAt = null)
        val queue = fixture.queue().copy(proposals = listOf(proposal))
        var opened by mutableStateOf(false)
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    if (opened) ReviewContent(ProposalReview(fixture.snapshot(proposal), emptyList(), null),
                        fixture.voter, fixture.now, false, {}, {}, { error("No signing in this test") })
                    else ProposalList(queue, fixture.now, {}, {}, { opened = true })
                }
            }
        }
        list.performScrollToNode(hasTestTag("proposal-5"))
        compose.onNodeWithText("Review cancellation", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("proposal-5").performClick()
        compose.onNodeWithTag("review-Cancel").assertExists()
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
    }
}
