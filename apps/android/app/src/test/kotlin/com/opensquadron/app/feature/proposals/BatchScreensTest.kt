package com.opensquadron.app.feature.proposals

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.data.live.*
import com.opensquadron.app.feature.sign.SignFlowAction
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.test.*
import kotlinx.coroutines.awaitCancellation
import opensquadron.chaincore.model.Address
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class BatchScreensTest {
    @get:Rule val compose = createComposeRule()
    private val list get() = compose.onNodeWithTag("review-scroll")

    private fun mount(
        getReview: () -> ProposalReview, checking: () -> Boolean = { false },
        refresh: () -> Unit = {}, load: BatchLoader,
    ) {
        compose.setContent {
            OsTheme {
                Surface(Modifier.fillMaxSize()) {
                    val review = getReview()
                    ReviewContent(review, review.snapshot.voters.first(), BatchFixture.NOW, checking(), refresh,
                        connect = { error("No wallet") }, sign = { error("No signing") },
                        selectedSquadron = review.proposal.creator, loadBatch = load)
                }
            }
        }
    }

    private fun noWalletControls() {
        SignFlowAction.entries.forEach { compose.onNodeWithTag("review-${it.name}").assertDoesNotExist() }
        compose.onNodeWithText("Connect wallet").assertDoesNotExist()
        compose.onNodeWithTag("review-check-pending").assertDoesNotExist()
    }

    @Test fun exactProposalShowsPartialProgressThenTheNextRawItemThenAnExplicitLastItem() {
        val f = BatchFixture()
        val review = f.review()
        val requests = mutableListOf<Long>()
        mount({ review }) { binding, first ->
            requests += first
            f.reader.loadBatchPage(binding, first)
        }
        compose.onNodeWithTag("review-other-squadron").assertExists()
        compose.onNodeWithTag("review-share").assertIsDisplayed()
        compose.onNodeWithText("3 of 7 executed").assertExists()
        noWalletControls()
        compose.onNodeWithTag("batch-outstanding").performScrollTo().performClick()
        compose.onNodeWithTag("batch-item-4").assertExists()
        compose.onNodeWithText("Next in order").assertExists()
        compose.onNodeWithTag("batch-raw-4").performScrollTo().performClick()
        compose.onNodeWithText("Account data hash").assertExists()
        compose.onNodeWithText("1. Program").assertExists()
        list.performScrollToNode(hasTestTag("batch-number"))
        compose.onNodeWithTag("batch-number").performScrollTo().performTextReplacement("08")
        compose.onNodeWithTag("batch-find").assertIsNotEnabled()
        compose.onNodeWithTag("batch-number").performTextReplacement("7")
        compose.onNodeWithTag("batch-find").assertIsEnabled().performScrollTo().performClick()
        compose.onNodeWithTag("batch-item-7").assertExists()
        compose.onNodeWithTag("batch-item-4").assertDoesNotExist()
        assertEquals(listOf(1L, 1L, 6L), requests)
        noWalletControls()
    }

    @Test fun anotherGroupImmediatelyDropsTheLastResultAndDoesNotRetryAMissingChild() {
        val f = BatchFixture()
        val review = f.review()
        f.records.remove(f.child(7))
        var waiting = false
        val requests = mutableListOf<Long>()
        mount({ review }) { binding, first ->
            requests += first
            if (waiting) awaitCancellation()
            f.reader.loadBatchPage(binding, first)
        }
        compose.onNodeWithText("3 of 7 executed").assertExists()
        list.performScrollToNode(hasText("Next items"))
        compose.onAllNodesWithText("Next items")[0].performScrollTo().performClick()
        compose.onNodeWithText("Progress unavailable").assertExists()
        compose.onNodeWithTag("batch-problem").assertTextContains("Item 7 is missing or closed.", substring = true)
        compose.onNodeWithTag("batch-progress").assertDoesNotExist()
        compose.onNodeWithTag("batch-item-6").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(50_000)
        assertEquals(listOf(1L, 6L), requests)
        waiting = true
        compose.onNodeWithText("First items").performScrollTo().performClick()
        compose.onNodeWithTag("batch-loading").assertExists()
        compose.onNodeWithTag("batch-progress").assertDoesNotExist()
        compose.onNodeWithTag("batch-problem").assertDoesNotExist()
        noWalletControls()
    }

    @Test fun aRefreshHidesThePreviousGroupAndRefusesALatePageFromAnOldHeader() {
        val f = BatchFixture()
        var review by mutableStateOf(f.review())
        val oldGroup = f.page(review.batchBinding())
        var checking by mutableStateOf(false)
        mount({ review }, { checking }, refresh = { checking = true }) { _, _ -> oldGroup }
        compose.onNodeWithText("3 of 7 executed").assertExists()
        compose.onNodeWithTag("batch-refresh").performClick()
        compose.onNodeWithTag("batch-progress").assertDoesNotExist()
        compose.onNodeWithTag("batch-loading").assertExists()
        f.records[f.tx] = f.records.getValue(f.tx).edited { it.putInt(87, 4) }
        val updated = f.review()
        compose.runOnIdle { review = updated; checking = false }
        compose.onNodeWithTag("batch-problem").assertTextContains("changed", substring = true)
        compose.onNodeWithTag("batch-progress").assertDoesNotExist()
        compose.onNodeWithTag("batch-item-1").assertDoesNotExist()
        noWalletControls()
    }

    @Test fun cancelledRunKeepsEarlierExecutionsVisibleWithoutAnOutstandingAction() {
        val f = BatchFixture(status = "cancelled")
        val review = f.review()
        mount({ review }) { binding, first -> f.reader.loadBatchPage(binding, first) }
        compose.onNodeWithText("3 of 7 executed").assertExists()
        compose.onNodeWithText("Cancellation stopped the remaining items. Earlier executions still stand.").assertExists()
        compose.onNodeWithTag("batch-outstanding").assertDoesNotExist()
        list.performScrollToNode(hasTestTag("batch-item-4"))
        compose.onAllNodesWithText("Stopped by cancellation")[0].assertExists()
        noWalletControls()
    }
}
