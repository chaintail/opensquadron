package com.opensquadron.app.feature.agents

import androidx.compose.runtime.*
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.push.*
import com.opensquadron.app.wallet.MemberPurpose
import com.opensquadron.app.wallet.MemberSignIn
import kotlinx.coroutines.*
import opensquadron.chaincore.model.*

internal enum class AgentPage { Overview, Policy, Consent, History, Run, Briefing, Pause }
internal data class ProposalFocus(val index: U64, val creator: Address, val payloadHash: String)
internal data class PauseReview(val key: Address, val started: Long)
private class AccessChanged : Exception()

/** Screen lifetime only. No bearer, private row or approval survives a new scope, lock or sign-out. */
internal class AgentDesk(
    val scope: AgentScope,
    val focus: ProposalFocus?,
    val trusted: Boolean,
    private val source: AgentSource,
    private val work: CoroutineScope,
    private val active: () -> Boolean,
    private val resumed: () -> Boolean,
    private val navigate: (ProposalTarget) -> Unit,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    var page by mutableStateOf(AgentPage.Overview)
        private set
    var agent by mutableStateOf<Agent?>(null)
        private set
    var roster by mutableStateOf<Roster?>(null)
        private set
    var policy by mutableStateOf<Policy?>(null)
        private set
    var checkedAt by mutableLongStateOf(0)
        private set
    var consent by mutableStateOf<MemberSignIn?>(null)
        private set
    var pauseReview by mutableStateOf<PauseReview?>(null)
        private set
    var authenticated by mutableStateOf(false)
        private set
    var history by mutableStateOf(emptyList<Run>())
        private set
    var more by mutableStateOf(false)
        private set
    var selected by mutableStateOf<Run?>(null)
        private set
    var linked by mutableStateOf<ProvenProposal?>(null)
        private set
    var briefing by mutableStateOf<Briefing?>(null)
        private set
    var message by mutableStateOf<String?>(null)
        private set
    var progress by mutableStateOf<String?>(null)
        private set
    var showing by mutableStateOf(false)
    val busy get() = progress != null
    val canRead get() = agent?.let { roster?.permits(it, scope) } == true
    val matchesCreator get() = agent?.let { it.key == focus?.creator && roster?.proposeOnly(it) == true } == true
    private var credential: PushSession? = null
    private var walletTrip = false
    private var pending: Job? = null
    private var revision = 0L
    private var previous = AgentPage.Overview

    private fun clearPrivate() {
        credential = null
        authenticated = false
        consent = null
        pauseReview = null
        history = emptyList()
        more = false
        briefing = null
        selected = null
        linked = null
        page = AgentPage.Overview
        previous = AgentPage.Overview
    }

    fun close() {
        revision++
        pending?.cancel()
        walletTrip = false
        progress = null
        message = null
        clearPrivate()
    }

    fun checkTime() {
        if (!active() || (!walletTrip && !resumed())) {
            close()
        } else if (credential?.validAt(clock()) == false || consent?.fresh(clock()) == false) {
            close()
            message = "Sign-in expired. Review a fresh request to continue."
        } else if (pauseReview?.let { clock() - it.started !in 0..60_000L } == true && !busy) {
            pauseReview = null
            page = AgentPage.Overview
            message = "Pause review expired. Check the current agent again."
        }
    }

    fun back() {
        if (busy) return
        pauseReview = null
        consent = null
        message = null
        page = if (page == AgentPage.Run) previous else AgentPage.Overview
    }

    private fun live() = trusted && active() && resumed() && credential?.validAt(clock()) != false

    private suspend fun ensureCurrent() {
        currentCoroutineContext().ensureActive()
        if (!live()) throw AccessChanged()
    }

    private suspend fun <T> checked(block: suspend () -> T): T {
        ensureCurrent()
        val value = block()
        ensureCurrent()
        return value
    }

    private fun launch(label: String, failure: String, block: suspend () -> Unit) {
        if (busy || !trusted || !active() || !resumed()) return
        val stamp = revision
        message = null
        progress = label
        pending = work.launch {
            try {
                checked(block)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: AccessChanged) {
                clearPrivate()
                roster = null
                message = "The session, agent or member changed. Refresh to verify access."
            } catch (_: AlertException) {
                clearPrivate()
                message = "Member access ended. Review your wallet and sign in again."
            } catch (_: Exception) {
                if (page == AgentPage.Consent) clearPrivate()
                if (page == AgentPage.Pause) {
                    pauseReview = null
                    agent = null
                    roster = null
                    checkedAt = 0L
                    clearPrivate()
                }
                message = failure
            } finally {
                if (stamp == revision) progress = null
            }
        }
    }

    fun refresh() {
        if (busy) return
        clearPrivate()
        agent = null
        roster = null
        checkedAt = 0L
        launch("Checking the agent and both RPCs…", "Couldn’t load the agent. Try again.") {
            val current = checked { source.agent() }
            if (current != null) require(current.multisig == scope.squad)
            agent = current
            if (focus == null || current?.key == focus.creator) {
                progress = "Verifying permissions on both RPCs…"
                roster = try {
                    checked { source.roster() }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    ensureCurrent()
                    message = "Couldn’t verify the member list on both mainnet RPCs. Private actions are unavailable."
                    null
                }
            }
            checkedAt = clock()
        }
    }

    fun showPolicy() = launch("Verifying policy signature…", "Couldn’t verify a policy for this squadron.") {
        policy = null
        val result = checked { source.policy() }
        policy = result
        page = AgentPage.Policy
    }

    /** Re-check both membership and the key before every private access, including after the wallet trip. */
    private suspend fun verified(): Agent {
        val prior = agent ?: throw AccessChanged()
        val latest = checked { source.agent() } ?: throw AccessChanged()
        val liveRoster = checked { source.roster() }
        if (prior.key != latest.key || prior.createdAt != latest.createdAt || !liveRoster.permits(latest, scope) ||
            (focus != null && focus.creator != latest.key)) throw AccessChanged()
        agent = latest
        roster = liveRoster
        checkedAt = clock()
        return latest
    }

    fun review() {
        if (!live() || busy || !canRead || authenticated) return
        val member = scope.identity()
        consent = MemberSignIn.readAgent(member.member.value, scope.squad.value, MemberSignIn.API, clock())
        page = AgentPage.Consent
        message = null
    }

    fun confirm(proof: MemberSignIn) {
        if (page != AgentPage.Consent || proof !== consent || !proof.fresh(clock())) return
        launch("Verifying member access…", "Wallet sign-in didn’t complete. Review a new request to try again.") {
            verified()
            val stamp = revision
            fun current() = stamp == revision && proof === consent && proof.fresh(clock()) && active()
            if (!current()) throw AccessChanged()
            progress = "Waiting for the connected wallet…"
            walletTrip = true
            val signature = try {
                val signed = source.authenticate(proof, ::current)
                if (!current()) throw AccessChanged()
                withTimeoutOrNull(5_000L) { while (!resumed()) delay(50) } ?: throw AccessChanged()
                signed
            } finally {
                walletTrip = false
            }
            ensureCurrent()
            progress = "Verifying the signed session…"
            verified()
            if (!current()) throw AccessChanged()
            val identity = checked { source.exchange(proof, signature) }
            if (!current() || identity.scope != scope.identity() || identity.purpose != MemberPurpose.AgentReview ||
                identity.issuedAt != proof.issuedAt || !identity.validAt(clock()) || identity.expiresAt > proof.expiresAt
            ) throw AccessChanged()
            consent = null
            credential = identity
            authenticated = true
            page = AgentPage.Overview
            progress = "Reading recent runs…"
            fetchRuns(emptyList())
        }
    }

    private fun session(): PushSession {
        val token = credential ?: throw AccessChanged()
        if (!live() || !canRead || token.scope != scope.identity() || token.purpose != MemberPurpose.AgentReview) {
            throw AccessChanged()
        }
        return token
    }

    private suspend fun fetchRuns(prior: List<Run>) {
        val result = checked { source.history(session(), prior) }
        require(result.all { it.multisig == scope.squad })
        more = result.size - prior.size == 10
        history = result
        page = AgentPage.History
        if (focus != null) {
            val match = result.singleOrNull { it.proposal?.index == focus.index }
            if (match == null) {
                message = "No matching proposal in these runs. Only a verified creation can explain this proposal."
            } else {
                detail(match.id, match)
            }
        }
    }

    fun runs(older: Boolean = false) {
        if (!authenticated || (older && !more)) return
        launch("Reading agent history…", "Couldn’t load the run history. Try again.") {
            verified()
            fetchRuns(if (older) history else emptyList())
        }
    }

    fun showBriefing() {
        if (!authenticated) return
        launch("Checking the latest briefing…", "Couldn’t verify the latest briefing.") {
            verified()
            val result = checked { source.briefing(session()) }
            require(result == null || result.multisig == scope.squad)
            briefing = result
            page = AgentPage.Briefing
        }
    }

    private suspend fun detail(id: String, expected: Run?) {
        val run = checked { source.run(session(), id) }
        require(run != null && run.multisig == scope.squad && run.id == id && (expected == null || expected == run))
        if (focus != null) require(run.proposal?.index == focus.index)
        if (page == AgentPage.Briefing) {
            val entry = requireNotNull(briefing?.agent?.singleOrNull { it.runId == id })
            require(entry.at == run.at && entry.status.name.removePrefix("V_").replace('_', '-') == run.status &&
                (entry.transactionIndex == null || entry.transactionIndex == run.proposal?.index))
        }
        val agent = requireNotNull(agent)
        progress = "Matching the creation on both RPCs…"
        val evidence = if (run.proposal == null) null else try {
            checked { source.proof(agent, run) }.also {
                require(it.target.multisig == scope.squad && it.target.index == run.proposal.index &&
                    it.signature == run.proposal.signature && (focus == null || it.payloadHash == focus.payloadHash))
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            ensureCurrent()
            null
        }
        if (evidence == null && run.proposal != null) {
            message = "Couldn’t match a finalized creation on both RPCs. No proposal link is available."
            if (focus != null) return
        }
        previous = page
        selected = run
        linked = evidence
        page = AgentPage.Run
    }

    fun openRun(id: String) {
        if (!authenticated || !runIdPattern.matches(id)) return
        val expected = history.singleOrNull { it.id == id }
        val row = briefing?.agent?.singleOrNull { it.runId == id }
        if (expected == null && row == null && briefing?.runId != id) return
        launch("Checking the run record…", "This run changed or couldn’t be verified. Refresh history.") {
            verified()
            detail(id, expected)
        }
    }

    fun openProposal() {
        val evidence = linked ?: return
        val run = selected ?: return
        if (page != AgentPage.Run || !authenticated) return
        launch("Rechecking the creation…", "Couldn’t recheck the proposal. Refresh history.") {
            val agent = verified()
            val fresh = checked { source.proof(agent, run) }
            require(fresh == evidence)
            session()
            navigate(evidence.target)
        }
    }

    fun pendingProposal(index: U64) {
        if (page != AgentPage.Briefing || !authenticated) return
        val report = briefing ?: return
        if (report.pending.none { it.transactionIndex == index } &&
            report.changes.filterIsInstance<BriefingChangeProposal>().none { it.transactionIndex == index }) return
        launch("Verifying proposal #${index.value}…", "The proposal couldn’t be verified on both RPCs.") {
            verified()
            val target = ProposalTarget(scope.squad, index)
            checked { source.check(target) }
            session()
            navigate(target)
        }
    }

    fun reviewPause() {
        val agent = agent ?: return
        if (!live() || busy || !authenticated || !canRead || agent.state != "active" || focus != null) return
        pauseReview = PauseReview(agent.key, clock())
        page = AgentPage.Pause
        message = null
    }

    fun pause(review: PauseReview) {
        if (review !== pauseReview || page != AgentPage.Pause || focus != null || !authenticated) return
        launch("Checking the agent before pausing…", "Pause wasn’t confirmed. Refresh the agent before trying again.") {
            val current = verified()
            if (current.key != review.key || current.state != "active" || clock() - review.started !in 0..60_000L) {
                throw AccessChanged()
            }
            progress = "Pausing agent…"
            val updated = checked { source.pause(session()) }
            require(updated.multisig == scope.squad && updated.key == review.key &&
                updated.createdAt == current.createdAt && updated.state == "paused")
            agent = updated
            checkedAt = clock()
            page = AgentPage.Overview
            pauseReview = null
            message = "Agent paused. Existing proposals are unchanged."
        }
    }
}
