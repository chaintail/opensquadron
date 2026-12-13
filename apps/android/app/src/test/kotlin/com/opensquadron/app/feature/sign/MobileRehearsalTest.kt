package com.opensquadron.app.feature.sign

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.connect.WalletChoices
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.*
import kotlin.test.*
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import opensquadron.chaincore.model.*
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Offline phone routes. Only navigation, a disposable wallet and endpoint responses are local. */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class MobileRehearsalTest {
    @get:Rule val compose = createComposeRule()

    private enum class PageId { Wallet, Welcome, Squadron, Inbox, Detail }
    private val f = SignFlowStateHolderTest()
    private val scope = TestScope()
    private val preview = RehearsalSimulation()
    private val pending = PendingSubmissionStore.inMemory()
    private var page by mutableStateOf(PageId.Wallet)
    private var owner by mutableStateOf<Address?>(null)
    private var squad by mutableStateOf<Address?>(null)
    private var detail by mutableStateOf<ProposalReview?>(null)
    private var now by mutableLongStateOf(1_796_385_360_000L)
    private val target = ProposalTarget(f.multisig, f.proposalIndex)
    private val chain = f.MutableChainState(chainNowMs = now, statusAtMs = now - 30_000L, timeLockSec = 600)
    private lateinit var bridge: WalletBridge
    private val harness = with(f) {
        scope.createHarness(
            chain = chain, store = MemoryAuthorizationStore(), nowMs = { now },
            pendingSubmissionStore = pending, onBridge = { bridge = it },
            scopeStillValid = { squad == multisig && owner == member2 },
            reviewStillValid = { prepared ->
                val seen = detail
                reviewMatches(seen, prepared) {
                    preview.check(prepared.snapshot, requireNotNull(seen).instructions, member2)
                }
            },
        )
    }
    private val holder get() = harness.first
    private val wallet get() = harness.second

    @After fun stop() { scope.cancel() }

    private fun open(next: ProposalTarget) {
        assertEquals(target, next)
        val read = runBlocking {
            loadReview(next, preview.pair, harness.third) { snapshot, ix ->
                preview.check(snapshot, ix, requireNotNull(owner))
            }
        }
        detail = assertIs<DetailRead.Ready>(read).review
        page = PageId.Detail
    }

    private fun inbox(): ProposalQueue {
        val members = chain.voters.map { Member(it, true, true, true, kind = MemberKind.V_human) }
        val row = chain.snapshot(now).proposal
        val snapshot = ProposalFixtures.squad.copy(
            multisig = f.multisig, members = members, threshold = chain.threshold, timeLockSec = chain.timeLockSec,
            vaults = listOf(SquadronSnapshotVaultsItem(0L, f.vault0)), transactionIndex = f.proposalIndex,
        )
        return ProposalQueue(requireNotNull(squad), owner)
            .resolve(RepositoryResult.Success(snapshot), RepositoryResult.Success(listOf(row)))
    }

    @Composable private fun Phone() {
        val state by holder.state.collectAsState()
        if (state.phase != SignPhase.Idle) {
            key(state.phase::class) {
                Page {
                    SignContent(
                        state, detail, close = { holder.dismiss(); open(target) },
                        acknowledge = holder::acknowledge, completedHold = { holder.onHoldProgress(1f) },
                        retry = holder::retry, refreshSettlement = holder::refreshSettlement,
                        checkExecution = { error("Reopen the proposal first") },
                    )
                }
            }
            return
        }
        when (page) {
            PageId.Wallet -> Page {
                WalletChoices(
                    listOf(WalletApp("org.example.member", "Rehearsal account", false),
                        WalletApp("org.example.other", "Other account", false)), null, {},
                ) { selected ->
                    check(selected.packageName == "org.example.member")
                    val result = runBlocking { bridge.connect(selected) }
                    owner = Address(assertIs<ConnectOutcome.Connected>(result).authorization.account.address)
                    page = PageId.Welcome
                }
            }
            PageId.Welcome -> Page {
                Welcome(owner, { page = PageId.Squadron }, { page = PageId.Wallet }, {})
            }
            PageId.Squadron -> SquadronPreview(
                f.multisig, null, false, verify = {
                    IdentityRead.Verified(SquadronIdentity(f.multisig, 2, chain.voters, chain.timeLockSec, null,
                        chain.snapshotSlot, chain.voters.toSet(), chain.executors.toSet()))
                }, endpointsKey = preview.pair, onSettings = {}, onClose = {}, onOpen = {
                    squad = it.address
                    page = PageId.Inbox
                },
            )
            PageId.Inbox -> ProposalList(inbox(), now, {}, {}, ::open)
            PageId.Detail -> {
                val view = requireNotNull(detail)
                ReviewContent(view, owner, now, false, { open(target) }, {}, sign = { action ->
                    check(action in view.choices(owner, now))
                    check(pendingAction(pending, target, owner) == null)
                    holder.selectAction(target.multisig, target.index, action, view.projection, view.snapshot)
                })
            }
        }
    }

    private fun idle() {
        scope.advanceUntilIdle()
        compose.waitForIdle()
    }

    private fun begin(night: Boolean = false) {
        chain.onSendSignedTransaction = {
            when (holder.state.value.action) {
                SignFlowAction.Approve -> {
                    chain.approved.add(f.member2)
                    chain.status = ProposalStatus.V_approved
                    chain.statusAtMs = chain.chainNowMs
                }
                SignFlowAction.Cancel -> {
                    chain.cancelled.add(f.member2)
                    if (chain.cancelled.size.toLong() >= chain.threshold) chain.status = ProposalStatus.V_cancelled
                }
                SignFlowAction.Execute -> {
                    check(chain.status == ProposalStatus.V_approved && now >= chain.statusAtMs + 600_000)
                    chain.status = ProposalStatus.V_executed
                }
                SignFlowAction.Reject -> {
                    chain.rejected.add(f.member2)
                    chain.status = ProposalStatus.V_rejected
                }
                else -> error("Unexpected handoff")
            }
            null
        }
        compose.setContent { OsTheme(darkTheme = night) { Surface(Modifier.fillMaxSize()) { Phone() } } }
        compose.onNodeWithTag("s01-wallet-org.example.member").performScrollTo().performClick()
        assertEquals(f.member2, owner)
        assertEquals(listOf(0), wallet.payloadsPerSession)
        compose.onNodeWithTag("s03-add").performScrollTo().performClick()
        compose.onNodeWithTag("s03-preview-add").performScrollTo().performClick()
        assertEquals(f.multisig, squad)
        val tag = "proposal-${f.proposalIndex.value}"
        compose.onNodeWithTag("proposal-list").performScrollToNode(hasTestTag(tag))
        compose.onNodeWithTag(tag).assertIsDisplayed().performClick()
        compose.onNodeWithTag("review-scroll").performScrollToNode(hasTestTag("simulation"))
        compose.onNodeWithTag("simulation").assertIsDisplayed()
        val simulated = requireNotNull(detail?.simulation)
        assertEquals(SimulationCheckVerdict.V_confirmed, simulated.verdict, simulated.error)
        assertEquals(2, simulated.diffs.size)
        assertEquals(1, preview.simulations.get())
        assertEquals(0, chain.sendCalls)
    }

    private fun reviewAndHold(action: SignFlowAction) {
        val previous = wallet.sessionCount
        compose.onNodeWithTag("review-${action.name}").assertIsEnabled().performClick()
        idle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        if (action == SignFlowAction.Execute) {
            assertTrue(holder.state.value.executeCheckPassed)
            compose.onNodeWithText("Execution simulation passed on this device.").assertExists()
        }
        if (holder.state.value.acknowledgement.required) {
            compose.onNodeWithTag("sign-ack").performScrollTo().performClick()
        }
        val hold = compose.onNodeWithTag("sign-hold").performScrollTo().assertIsEnabled()
        hold.performTouchInput { click() }
        idle()
        assertEquals(previous, wallet.sessionCount)
        hold.performSemanticsAction(SemanticsActions.OnLongClick)
        idle()
        assertEquals(previous + 1, wallet.sessionCount)
        assertEquals(1, wallet.payloadsPerSession.last())
        assertTrue(wallet.signAndSendCalls.isEmpty())
    }

    private fun back() {
        compose.onNodeWithText("Back to proposal").performScrollTo().performClick()
        idle()
        assertEquals(SignPhase.Idle, holder.state.value.phase)
    }

    private fun approve() {
        reviewAndHold(SignFlowAction.Approve)
        compose.onNodeWithText("Approval recorded").assertIsDisplayed()
        assertTrue(preview.simulations.get() >= 3)
        compose.onNodeWithTag("next-execution").assertDoesNotExist()
        back()
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.onNodeWithTag("review-Cancel").assertIsEnabled()
    }

    @Test fun approveWaitSimulateExecuteAndRecoverWithoutAnotherSignature() {
        begin()
        approve()
        compose.runOnIdle { now += 599_999L; chain.chainNowMs = now }
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.runOnIdle { now += 1L; chain.chainNowMs = now }
        compose.onNodeWithTag("review-Execute").assertIsEnabled()
        chain.confirmResult = ConfirmResult.Unknown("Connection interrupted")
        reviewAndHold(SignFlowAction.Execute)
        val lost = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertTrue(lost.unsettled)
        assertEquals(SignFlowAction.Execute, pendingAction(pending, target, owner))
        compose.onNodeWithTag("sign-hold").assertDoesNotExist()
        chain.signatureCheckResult = SignatureCheckResult.Landed(
            SignatureStatus(requireNotNull(lost.signature), chain.snapshotSlot, Commitment.V_finalized, null),
        )
        compose.onNode(hasText("Check confirmation") and hasClickAction()).performScrollTo().performClick()
        idle()
        compose.onNodeWithText("Execution confirmed").assertIsDisplayed()
        assertNull(pendingAction(pending, target, owner))
        assertEquals(listOf(0, 1, 1), wallet.payloadsPerSession)
        assertEquals(2, chain.sendCalls)
        back()
        assertEquals(ProposalStatus.V_executed, detail?.proposal?.status)
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.onNodeWithTag("review-Cancel").assertDoesNotExist()
    }

    @Test fun partialCancellationWarnsUntilASecondVoteEndsTheTimedTransfer() {
        begin(night = true)
        approve()
        chain.stale = true
        compose.onNodeWithText("Refresh").performClick()
        compose.onNodeWithText("Approved under earlier settings.", substring = true).assertExists()
        reviewAndHold(SignFlowAction.Cancel)
        compose.onNodeWithText("Cancellation vote recorded").assertIsDisplayed()
        compose.onNodeWithText("1 of 2 cancellation votes", substring = true).assertExists()
        compose.onNodeWithText("Proposal cancelled").assertDoesNotExist()
        back()
        compose.onNodeWithTag("review-Cancel").assertDoesNotExist()
        compose.onNodeWithText("You voted to cancel.", substring = true).assertIsDisplayed()
        compose.runOnIdle {
            chain.cancelled.add(f.member1)
            chain.status = ProposalStatus.V_cancelled
        }
        compose.onNodeWithText("Refresh").performClick()
        assertEquals(ProposalStatus.V_cancelled, detail?.proposal?.status)
        compose.runOnIdle { now += 600_000L; chain.chainNowMs = now }
        compose.onNodeWithTag("review-Execute").assertDoesNotExist()
        compose.onNodeWithTag("review-Cancel").assertDoesNotExist()
        assertEquals(2, chain.sendCalls)
    }

    @Test fun contradictedPreviewBlocksApprovalAndLeavesARejectionVote() {
        begin()
        preview.shortBy = 1L
        compose.onNodeWithTag("review-scroll").performScrollToIndex(0)
        compose.onNodeWithText("Refresh").performClick()
        assertEquals(SimulationCheckVerdict.V_contradicted, detail?.simulation?.verdict)
        compose.onNodeWithTag("review-Approve").assertDoesNotExist()
        reviewAndHold(SignFlowAction.Reject)
        compose.onNodeWithText("Proposal rejected").assertIsDisplayed()
        assertEquals(1, chain.sendCalls)
    }
}
