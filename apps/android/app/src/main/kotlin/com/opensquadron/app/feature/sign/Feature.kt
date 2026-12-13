package com.opensquadron.app.feature.sign

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import kotlinx.coroutines.delay
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.rpc.SolanaRpc

object ProposalFeature : Feature {
    override val route = "proposal/{multisig}/{index}"
    override val title = "Proposal"
    override val placement = Placement.Pushed
    override val screenId = "s10"
    override val links = listOf(AppLink.PROPOSAL_LINK_PATTERN, AppLink.PROPOSAL_WEB_LINK_PATTERN)

    private fun target(args: RouteArgs) = ProposalTarget.parse(args.optional("multisig"), args.optional("index"))

    @Composable
    override fun BarTitle(args: RouteArgs) {
        Text(
            target(args)?.let { "Proposal #${it.index.value}" } ?: title,
            style = MaterialTheme.typography.titleLarge,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val target = target(args)
        if (target == null) {
            Page {
                Message("Invalid proposal link. Check the squadron address and proposal number.")
                OsButton("View proposals", { nav.open("proposals") }, wide = true)
            }
            return
        }
        val session = rememberSquadronSession()
        val problem = session.endpoints.problem()
        if (problem != null) {
            Page {
                Message(problem)
                OsButton("RPC settings", { nav.open("settings") }, wide = true)
            }
            return
        }
        // A link identifies one squadron and index. Changing the selected squadron, signer or
        // RPC pair invalidates all cached review data, including acknowledgement and hold state.
        key(session, target) { ProposalJourney(target, session, nav) }
    }
}

internal suspend fun reviewMatches(
    review: ProposalReview?,
    prepared: PreparedSignContext,
    simulate: suspend () -> opensquadron.chaincore.model.SimulationCheck,
): Boolean {
    if (review == null || !SignRules.sameShown(review.snapshot, prepared.snapshot) ||
        !review.allows(prepared.action, System.currentTimeMillis())) return false
    if (prepared.action == SignFlowAction.ApproveAndExecute) return false
    if (prepared.action != SignFlowAction.Approve || review.proposal.kind != ProposalViewKind.V_vault) return true
    val seen = review.simulation ?: return false
    if (seen.verdict == SimulationCheckVerdict.V_unconfirmed || review.instructions.isEmpty()) return false
    val fresh = simulate()
    return fresh.error == null && fresh.scope == seen.scope && fresh.verdict == seen.verdict &&
        fresh.reason == seen.reason && fresh.diffs == seen.diffs
}

/** Reconcile a previous send before attempting a different vote on the same proposal. */
internal fun pendingAction(
    pending: PendingSubmissionStore,
    target: ProposalTarget,
    signer: Address?,
): SignFlowAction? {
    if (signer == null) return null
    for (action in listOf(SignFlowAction.Approve, SignFlowAction.Reject, SignFlowAction.Cancel, SignFlowAction.Execute)) {
        when (val conflict = pending.findConflict(target.multisig, target.index, action, signer)) {
            is PendingConflict.AwaitingReceipt -> return conflict.dispatch.action
            is PendingConflict.Valid, is PendingConflict.Unreadable -> return action
            null -> Unit
        }
    }
    return null
}

/** Looking up a link only reads local conflict state. Reconciliation requires the returned action. */
internal fun pendingCheck(
    pending: PendingSubmissionStore,
    target: ProposalTarget,
    signer: Address?,
    holder: SignFlowStateHolder,
    current: () -> Boolean,
): (() -> Unit)? {
    if (signer == null) return null
    val previous = pendingAction(pending, target, signer) ?: return null
    return {
        if (current()) holder.checkPending(target.multisig, target.index, previous, signer)
    }
}

@Composable
private fun ProposalJourney(target: ProposalTarget, session: SquadronSession, nav: ShellNavigator) {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val lock by AppLock.Main.state.collectAsState()
    val visible = foreground()
    val resumed by rememberUpdatedState(visible)
    val pair = session.endpoints
    val pending = remember { PendingSubmissionStore.preferences(context) }
    var reviewed by remember { mutableStateOf<ProposalReview?>(null) }
    var revision by remember { mutableIntStateOf(0) }

    fun currentSession(): Boolean {
        val current = session.directory.session()
        return current.endpoints == pair && current.member == session.member && current.active == session.active
    }

    val holder = remember {
        val rpc = SolanaRpc(pair.primary, pair.secondary)
        SignFlowStateHolder.live(
            scope = scope,
            primaryRpcEndpoint = pair.primary,
            verificationRpcEndpoint = pair.secondary,
            walletTransport = MwaWalletTransport.Main,
            authorizationStore = PreferencesAuthorizationStore(context),
            pendingSubmissionStore = pending,
            walletTrips = AppLock.Main,
            scopeStillValid = { beforeWallet ->
                (!beforeWallet || resumed) && AppLock.Main.state.value != LockState.Locked && currentSession()
            },
            reviewStillValid = { prepared ->
                val current = reviewed
                reviewMatches(current, prepared) {
                    simulateVault(rpc, prepared.snapshot, requireNotNull(current).instructions, session.member)
                }
            },
        )
    }
    val state by holder.state.collectAsState()
    val open = state.phase != SignPhase.Idle
    val unlocked = lock != LockState.Locked

    fun close() {
        if (!holder.state.value.dismissible) return
        holder.dismiss()
        reviewed = null
        revision++
        if (!currentSession()) session.directory.walletChanged()
    }

    LaunchedEffect(unlocked, visible) {
        if (!unlocked || !visible) {
            // A partial hold or a reviewed transaction never survives app backgrounding. Wallet
            // and sending phases stay alive, with the modal hidden behind the system lock.
            if (holder.state.value.phase is SignPhase.Ready) close()
            return@LaunchedEffect
        }
        if (!holder.state.value.sessionActive && !currentSession()) session.directory.walletChanged()
    }
    if (!unlocked) return
    val checkPending = remember(revision, visible, open) {
        pendingCheck(pending, target, session.member, holder) {
            resumed && AppLock.Main.state.value != LockState.Locked && currentSession()
        }
    }
    LaunchedEffect(visible, open) {
        if (open && visible) while (true) {
            holder.tick()
            delay(1_000)
        }
    }
    ReviewScreen(target, session, nav, open, revision, checkPending) { review, action ->
        if (holder.state.value.phase == SignPhase.Idle && review.target == target && resumed &&
            action in review.choices(session.member, System.currentTimeMillis())
        ) {
            if (!currentSession()) {
                session.directory.walletChanged()
            } else if (pendingAction(pending, target, session.member) != null) {
                // A receipt appeared during review. Require a separate tap even in this race.
                revision++
            } else {
                reviewed = review
                holder.selectAction(target.multisig, target.index, action, review.projection, review.snapshot)
            }
        }
    }
    if (open && visible) {
        SignSheet(
            state = state,
            reviewed = reviewed,
            close = ::close,
            acknowledge = holder::acknowledge,
            retry = holder::retry,
            refreshSettlement = holder::refreshSettlement,
            checkExecution = { candidate ->
                val next = runCatching {
                    val instructions = if (candidate.proposal.kind == ProposalViewKind.V_vault) {
                        StoredMessages.decompile(candidate.payload, candidate.lookupTables, StoredMessages.Encoding.COMPACT)
                    } else emptyList()
                    ProposalReview(candidate, instructions, candidate.proposal.simulation)
                }.getOrNull()
                // A server review was for the previous proposal state. Reopen S10 for execution.
                if (reviewed?.checks?.available != true && next != null && currentSession() && next.target == target && resumed &&
                    SignFlowAction.Execute in next.choices(session.member, System.currentTimeMillis())
                ) {
                    reviewed = next
                    holder.selectAction(
                        target.multisig, target.index, SignFlowAction.Execute, next.projection, next.snapshot,
                    )
                } else close()
            },
            completedHold = {
                val ready = holder.state.value
                if (resumed && ready.phase is SignPhase.Ready && ready.hold.enabled &&
                    ready.action?.let { reviewed?.allows(it, System.currentTimeMillis()) } == true &&
                    reviewed?.target == target && currentSession() && ready.signer?.address == session.member
                ) {
                    // Kit emits only after the entire hold, including its accessible alternative.
                    holder.onHoldStarted()
                    holder.onHoldElapsed(ready.hold.durationMs)
                } else close()
            },
        )
    }
}
