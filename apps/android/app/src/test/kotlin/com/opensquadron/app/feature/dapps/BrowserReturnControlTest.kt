package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.TransferResult
import com.opensquadron.app.feature.swap.SwapResult
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Test

/** The website's document must lose access on every transition below. Its receipt and an
 * unresolved native journal are both absent after a confirmed result leaves that document. */
class BrowserReturnControlTest {
    private fun assertLocalReceiptOnly(visit: BrowserVisit, result: JsonObject) {
        val receipt = assertNotNull(visit.receipt)
        val payload = result.getValue("payload").jsonObject
        assertEquals(setOf("status", "index", "proposal"), payload.keys)
        assertEquals("submitted", payload.getValue("status").jsonPrimitive.content)
        assertEquals(receipt.index, payload.getValue("index").jsonPrimitive.content)
        assertEquals(receipt.proposal, payload.getValue("proposal").jsonPrimitive.content)
        assertNull(visit.pending)
    }

    @Test fun paymentProposalSurvivesEvenIfDisconnectRefreshNavigationOrCloseDropsTheSiteReceipt() = runBlocking<Unit> {
        for (step in 0..4) {
            val f = SitePayments.web()
            f.offer()
            val receipt = assertIs<TransferResult.Created>(f.workflow.submit(f.preview(), f.request.requestHash))
            val p = receipt.attempt.proposal
            val visit = f.visit
            val token = (f.call.action as BrowserRequest.Propose).session
            visit.submitted(f.call, f.transfer, ProposalReceipt(p.index, p.proposalAddress, true))
            assertLocalReceiptOnly(visit, f.last)
            when (step) {
                0 -> visit.close()
                1 -> visit.start(f.site.url)
                2 -> assertTrue(visit.historyChanged(f.site.url + "#failed"))
                3 -> visit.start("https://other.example.org/")
                else -> f.receive("""{"action":"disconnect","session":"$token"}""")
            }
            assertNull(visit.receipt)
            assertFalse(visit.connected)
            assertFalse(visit.matches(f.call, f.transfer))
            assertNull(f.bank.journal)
            assertEquals(1, f.bank.walletCalls)
            assertEquals(1, f.bank.releases)
            assertEquals(1, f.bank.sent)
        }
    }

    @Test fun newSwapRequestCannotReuseOrRecoverAnEarlierDocumentReply() = runBlocking<Unit> {
        val f = SiteSwapFixture()
        val (call, request) = f.offer()
        val workflow = f.bank.workflow()
        val result = assertIs<SwapResult.Created>(workflow.submit(request.preview(workflow)))
        f.visit.submitted(call, request, result)
        assertLocalReceiptOnly(f.visit, f.last)
        val before = f.replies.size
        f.request(f.bank.packet(block = BrowserFixtures.key(48)))
        assertNull(f.visit.receipt)
        val next = assertNotNull(f.visit.pending)
        f.visit.reject(next, BrowserIssue.Denied)
        f.visit.submitted(call, request, result)
        assertEquals(before + 1, f.replies.size)
        assertTrue("error" in f.last)
        assertNull(f.visit.receipt)
        assertNull(f.bank.journal)
        assertEquals(1, f.bank.walletCalls)
        assertEquals(1, f.bank.releases)
        assertEquals(1, f.bank.sent)
    }
}
