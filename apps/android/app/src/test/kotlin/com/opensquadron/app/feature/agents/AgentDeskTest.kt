package com.opensquadron.app.feature.agents

import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.push.*
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.holdLabels
import com.opensquadron.app.wallet.MemberPurpose
import com.opensquadron.app.wallet.MemberSignIn
import com.opensquadron.app.wallet.WalletTestData
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.*
import org.junit.Test

internal class AgentRig(
    work: CoroutineScope,
    focus: ProposalFocus? = null,
    val scope: AgentScope = AgentFixtures.scope,
    trusted: Boolean = true,
) : AgentSource {
    val data = AgentFixtures
    var now = data.now
    var live = true
    var foreground = true
    var permissions = data.roster
    var profile = data.agent
    var calls = mutableListOf<String>()
    var afterWallet: () -> Unit = {}
    var afterQuery: () -> Unit = {}
    var afterExchange: () -> Unit = {}
    var afterPatch: () -> Unit = {}
    var challenge: MemberSignIn? = null
    var tokenPurpose = MemberPurpose.AgentReview
    var denyHistory = false
    var badProof = false
    var wrongRun = false
    val opened = mutableListOf<ProposalTarget>()
    val desk = AgentDesk(scope, focus, trusted, this, work, { live }, { foreground }, { opened.add(it) }, { now })
    override suspend fun agent() = profile.also { calls.add("profile") }
    override suspend fun policy() = data.policy
    override suspend fun roster() = permissions.also { calls.add("roster") }
    override suspend fun authenticate(proof: MemberSignIn, valid: () -> Boolean): String {
        check(valid() && proof === desk.consent)
        calls.add("wallet")
        challenge = proof
        afterWallet()
        return "proof"
    }
    override suspend fun exchange(proof: MemberSignIn, signature: String): PushSession {
        check(proof === challenge && signature == "proof")
        calls.add("exchange")
        afterExchange()
        return PushSession(scope.identity(), "x".repeat(43), proof.expiresAt, tokenPurpose, proof.issuedAt)
    }
    override suspend fun history(session: PushSession, prior: List<Run>): List<Run> {
        calls.add("history")
        check(session.scope == scope.identity() && session.purpose == MemberPurpose.AgentReview)
        if (denyHistory) throw AlertException(AlertFailure.Expired)
        afterQuery()
        return listOf(data.run)
    }
    override suspend fun run(session: PushSession, id: String) =
        if (wrongRun) data.run.copy(id = "wrong") else data.run
    override suspend fun briefing(session: PushSession) = data.brief
    override suspend fun pause(session: PushSession): Agent {
        check(session.scope == scope.identity() && session.purpose == MemberPurpose.AgentReview)
        calls.add("pause")
        profile = profile.copy(state = "paused")
        afterPatch()
        return profile
    }
    override suspend fun proof(agent: Agent, run: Run): ProvenProposal {
        calls.add("proof")
        val claim = requireNotNull(run.proposal)
        return ProvenProposal(ProposalTarget(data.squad, claim.index), if (badProof) "changed" else "expected",
            claim.signature, 11)
    }
    override suspend fun check(target: ProposalTarget) {
        calls.add("verify")
    }
    fun start() {
        desk.refresh()
        desk.review()
    }
    fun authorize() {
        start()
        desk.confirm(requireNotNull(desk.consent))
    }
}

class AgentDeskTest {
    private val f = AgentFixtures

    @Test fun publicReviewNeverOpensWalletAndNonmembersCannotReadOrPause() {
        val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
        rig.start()
        assertEquals(AgentPage.Consent, rig.desk.page)
        assertEquals(listOf("profile", "roster"), rig.calls)
        assertTrue(requireNotNull(rig.desk.consent).message.contains("separately confirm pausing"))
        rig.desk.reviewPause()
        assertNull(rig.desk.pauseReview)
        for (mask in listOf(0, 2, 3, 5, 7)) {
            val wrong = AgentRig(CoroutineScope(Dispatchers.Unconfined))
            wrong.permissions = wrong.permissions.copy(permissions = mapOf(f.member to 6, f.agent.key to mask))
            wrong.start()
            assertNull(wrong.desk.consent)
        }
        val watch = AgentRig(CoroutineScope(Dispatchers.Unconfined), scope = f.scope.copy(member = null))
        watch.start()
        assertFalse(watch.desk.canRead)
        val off = AgentRig(CoroutineScope(Dispatchers.Unconfined), trusted = false)
        off.start()
        assertTrue(off.calls.isEmpty())
    }

    @Test fun signInReadsOnlyUntilASeparateExplicitPauseAndNeverRepeats() {
        val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
        rig.authorize()
        val desk = rig.desk
        assertEquals(AgentPage.History, desk.page)
        assertEquals(listOf(f.run), desk.history)
        desk.confirm(requireNotNull(rig.challenge))
        assertEquals(1, rig.calls.count { it == "wallet" })
        desk.back()
        desk.reviewPause()
        val review = requireNotNull(desk.pauseReview)
        desk.pause(review.copy())
        assertFalse("pause" in rig.calls)
        desk.pause(review)
        desk.pause(review)
        assertEquals(1, rig.calls.count { it == "pause" })
        assertEquals("paused", desk.agent?.state)
        desk.reviewPause()
        assertNull(desk.pauseReview)
        val labels = holdLabels(HoldVerb.Pause, "this agent")
        assertEquals("Pausing agent", labels.done)
        assertEquals("Hold to pause this agent", labels.accessible)
    }

    @Test fun losingScopeAtEachAwaitDiscardsAllPrivateResults() {
        for (step in 0..3) {
            val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
            when (step) {
                0 -> rig.afterWallet = { rig.live = false }
                1 -> rig.afterExchange = { rig.live = false }
                2 -> rig.afterQuery = { rig.foreground = false }
                else -> rig.afterQuery = { rig.now += 600_000 }
            }
            rig.authorize()
            assertFalse(rig.desk.authenticated)
            assertTrue(rig.desk.history.isEmpty())
            if (step == 0) assertFalse("exchange" in rig.calls)
            if (step < 2) assertFalse("history" in rig.calls)
        }
    }

    @Test fun onlyCurrentMembersAndTheSameReviewedAgentCanFinishAuthentication() {
        for (scenario in 0..3) {
            val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
            rig.afterWallet = {
                when (scenario) {
                    0 -> rig.permissions = rig.permissions.copy(permissions = mapOf(f.agent.key to 1))
                    1 -> rig.profile = f.agent.copy(key = f.member)
                    2 -> rig.profile = f.agent.copy(state = "notMember")
                    3 -> rig.profile = f.agent.copy(createdAt = rig.now)
                }
            }
            rig.authorize()
            assertFalse("exchange" in rig.calls)
            assertFalse(rig.desk.authenticated)
        }
    }

    @Test fun expirySignedOutAndUnauthorizedReadsClearSensitiveRows() {
        for (step in 0..3) {
            val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
            rig.authorize()
            assertTrue(rig.desk.authenticated)
            rig.desk.showBriefing()
            assertNotNull(rig.desk.briefing)
            when (step) {
                0 -> rig.now += 600_000
                1 -> rig.desk.close()
                2 -> { rig.denyHistory = true; rig.desk.runs() }
                else -> rig.foreground = false
            }
            rig.desk.checkTime()
            assertFalse(rig.desk.authenticated)
            assertTrue(rig.desk.history.isEmpty())
            assertNull(rig.desk.briefing)
        }
    }

    @Test fun anExpiredChangedOrRevokedPauseNeverSendsARequest() {
        for (step in 0..3) {
            val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
            rig.authorize()
            rig.desk.back()
            rig.desk.reviewPause()
            val review = requireNotNull(rig.desk.pauseReview)
            when (step) {
                0 -> rig.now += 60_001
                1 -> rig.profile = f.agent.copy(key = f.member)
                2 -> rig.profile = f.agent.copy(state = "paused")
                else -> rig.permissions = rig.permissions.copy(permissions = emptyMap())
            }
            rig.desk.pause(review)
            assertFalse("pause" in rig.calls)
        }
    }

    @Test fun changedPauseResponseDoesNotClaimSuccess() {
        val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
        rig.authorize()
        rig.desk.back()
        rig.desk.reviewPause()
        rig.afterPatch = { rig.profile = rig.profile.copy(key = f.member) }
        rig.desk.pause(requireNotNull(rig.desk.pauseReview))
        assertNull(rig.desk.agent)
        assertFalse(rig.desk.authenticated)
        assertTrue(rig.desk.message.orEmpty().contains("wasn’t confirmed"))
    }

    @Test fun whyRequiresTheSameVerifiedInstructionsBeforeShowingAReason() {
        val focus = ProposalFocus(requireNotNull(f.run.proposal).index, f.agent.key, "expected")
        val valid = AgentRig(CoroutineScope(Dispatchers.Unconfined), focus)
        valid.authorize()
        assertEquals(AgentPage.Run, valid.desk.page)
        assertNotNull(valid.desk.linked)
        valid.badProof = true
        valid.desk.openProposal()
        assertTrue(valid.opened.isEmpty())
        for (step in 0..2) {
            val other = if (step == 2) focus.copy(index = U64("999")) else focus
            val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined), other)
            rig.badProof = step == 0
            rig.wrongRun = step == 1
            rig.authorize()
            assertNull(rig.desk.linked)
            assertNull(rig.desk.selected)
        }
    }

    @Test fun independentNavigationRequiresReviewedRunOrBriefingReference() {
        val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
        rig.authorize()
        rig.desk.openRun("unknown")
        assertNull(rig.desk.selected)
        rig.desk.openRun(f.run.id)
        rig.desk.openProposal()
        assertEquals(2, rig.calls.count { it == "proof" })
        assertEquals(ProposalTarget(f.squad, requireNotNull(f.run.proposal).index), rig.opened.single())
        rig.desk.showBriefing()
        rig.desk.pendingProposal(U64("999"))
        assertEquals(1, rig.opened.size)
        rig.desk.pendingProposal(f.brief.pending.first().transactionIndex)
        assertEquals(2, rig.opened.size)
    }

    @Test fun credentialsNeverCrossAlertAndAgentBoundaries() = runTest {
        val proof = MemberSignIn.readAgent(f.member.value, f.squad.value, MemberSignIn.API, f.now)
        val alert = MemberSignIn.create(f.member.value, f.squad.value, MemberSignIn.API, f.now)
        val key = WalletTestData.keyPair(1777)
        val bytes = key.sign(proof.message.toByteArray())
        assertFalse(alert.verify(key.account(), bytes))
        assertFails { MemberSignIn.readAgent(f.member.value, f.squad.value, "https://example.com", f.now) }
        val review = PushSession(f.scope.identity(), "x".repeat(43), proof.expiresAt, MemberPurpose.AgentReview, f.now)
        val alerts = PushSession(f.scope.identity(), "x".repeat(43), proof.expiresAt)
        val endpoint = HttpDeviceEndpoint(AlertHttp { _, _, _ -> error("No alert requests allowed") }, { f.now })
        assertFailsWith<IllegalArgumentException> { endpoint.register(review, "a", setOf(PushType.entries.first())) }
        assertFailsWith<IllegalArgumentException> { endpoint.remove(review, "a".repeat(64), null) }
        AgentRequest.Run.checkSession(f.squad, review, f.now)
        assertFails { AgentRequest.Run.checkSession(f.squad, alerts, f.now) }
        assertFails { AgentRequest.Run.checkSession(f.member, review, f.now) }
        assertFails { AgentRequest.Policy.checkSession(f.squad, review, f.now) }
        assertFails { AgentRequest.Run.checkSession(f.squad, review, f.now - 1) }
        assertFails { AgentRequest.Pause.checkSession(f.squad, review, proof.expiresAt) }
        val rig = AgentRig(CoroutineScope(Dispatchers.Unconfined))
        rig.tokenPurpose = MemberPurpose.Alerts
        rig.authorize()
        assertFalse(rig.desk.authenticated)
        assertFalse("history" in rig.calls)
    }

    @Test fun onlyClosedReadRoutesAndThePauseResourceExist() {
        val base = "squadrons/${f.squad.value}/agent"
        assertEquals("$base/runs?limit=10&before=last", AgentRequest.Runs.path(f.squad, "last"))
        assertEquals("$base/runs/last", AgentRequest.Run.path(f.squad, "last"))
        assertEquals("$base/briefings/latest", AgentRequest.Briefing.path(f.squad))
        assertEquals(base, AgentRequest.Pause.path(f.squad))
        for (id in listOf("..", "a/b", "one?two", "x".repeat(65), "a%2fb", "one\n")) {
            assertFails { AgentRequest.Run.path(f.squad, id) }
            assertFails { AgentRequest.Runs.path(f.squad, id) }
        }
        assertFails { AgentRequest.Pause.path(f.squad, "runNow") }
    }
}
