package com.opensquadron.app.data.live

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.activity.ActivityHarness
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.sign.SignFlowAction
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.RpcTransportException
import opensquadron.chaincore.rpc.SolanaRpc
import org.junit.Test

/** The legacy list is intentionally bounded. An empty result is not an empty decision queue. */
class LegacyProposalDiscoveryTest {
    private val h = ActivityHarness()
    private val key = h.scope.squadron
    private val rpc = SolanaRpc(h.pair.primary, h.pair.secondary, RpcTransport { endpoint, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        if (request.getValue("method").jsonPrimitive.content == "getProgramAccounts") {
            throw RpcTransportException("Provider has no program index")
        }
        h.transport.post(endpoint, body)
    })
    private val reader = VerifiedChainReader(rpc)
    private fun legacy() = assertIs<RepositoryResult.Success<List<ProposalView>>>(reader.loadProposals(key)).value

    @Test fun staleSettingsPetitionNowAppearsForEligibleVotersWithoutExecution() {
        val fixture = ProposalFixtures
        val member = fixture.voter
        val prior = fixture.squad.members.first { it.vote && it.key != member }.key
        val view = fixture.rows[4].copy(kind = ProposalViewKind.V_config, stale = true,
            executableAt = null, cancelled = listOf(prior))
        val queue = fixture.queue().copy(proposals = listOf(view))
        assertEquals(listOf(SignFlowAction.Cancel), allowedActions(fixture.snapshot(view), member, fixture.now))
        assertEquals(listOf(view), queue.rows(QueueTab.Mine, fixture.now))
        assertEquals("Review cancellation", view.requestLabel(queue.member, fixture.now, queue.roster))
        assertNull(view.copy(cancelled = listOf(member)).requestLabel(queue.member, fixture.now, queue.roster))
        assertNull(view.copy(cancelled = listOf(view.multisig)).requestLabel(queue.member, fixture.now, queue.roster))
        assertNull(view.copy(executableAt = 1L, cancelled = emptyList()).requestLabel(queue.member, fixture.now, queue.roster))
        assertTrue(queue.rows(QueueTab.Active, fixture.now).isEmpty())
        assertEquals(listOf(view), queue.rows(QueueTab.History, fixture.now))
    }
}
