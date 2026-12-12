package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.dapps.BrowserFixtures.Visit
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import opensquadron.chaincore.tx.wire.Base58
import org.junit.Test

class BrowserVisitTest {
    private val f = BrowserFixtures

    @Test fun cannotRequestFromFrameOtherOriginDifferentDocumentOrBackground() {
        val app = Visit()
        app.request(top = false)
        app.request(origin = null)
        app.request(origin = f.site.origin + ".example.org")
        app.request(origin = "http://jup.ag")
        app.request(url = f.site.url + "?other")
        app.visit.visible = false
        app.request()
        app.visit.visible = true
        app.visit.start(f.site.url)
        app.request()
        app.visit.commit(f.site.url, f.site.url + "?other")
        app.request()
        app.visit.commit(f.site.url, "https://kamino.com")
        app.request()
        assertEquals(9, app.replies.size)
        assertTrue(app.replies.all { "error" in it && f.vault.address.value !in it })
        assertEquals(BrowserIssue.Navigation, app.visit.blocked)
        assertNull(app.visit.pending)
    }

    @Test fun onlyExplicitConsentSharesDerivedVaultAndSingleInMemoryCapability() {
        val app = Visit()
        app.request()
        assertTrue(app.replies.isEmpty())
        assertFalse(app.visit.connected)
        val call = assertNotNull(app.visit.pending)
        app.request()
        assertTrue("error" in app.last)
        assertSame(call, app.visit.pending)
        app.visit.consent(call)
        val reply = app.payload
        assertEquals(setOf("session", "address", "publicKey"), reply.keys)
        assertEquals(f.vault.address.value, reply.getValue("address").jsonPrimitive.content)
        assertEquals(Base58.publicKey(f.vault.address.value).map { it.toInt() and 255 },
            reply.getValue("publicKey").jsonArray.map { it.jsonPrimitive.int })
        assertFalse(f.creator.value in reply.toString())
        assertFalse(f.squad.multisig.value in reply.toString())
        assertTrue(app.visit.connected)
        app.request()
        assertTrue("error" in app.last)
        assertNull(app.visit.pending)
    }

    @Test fun connectDenialIsStickyAndConsentCannotBeReplayed() {
        val app = Visit()
        app.request()
        val call = assertNotNull(app.visit.pending)
        app.visit.reject(call, BrowserIssue.Denied)
        app.visit.consent(call)
        app.visit.start(f.site.url)
        app.visit.commit(f.site.url, f.site.url)
        app.request()
        assertNull(app.visit.pending)
        assertFalse(app.visit.connected)
        assertEquals(2, app.replies.size)
        assertTrue(app.replies.all { "error" in it })
    }

    @Test fun requestRequiresExactSessionVaultAndConnectedMember() {
        val app = Visit()
        val token = app.grant()
        app.request(f.propose(f.uuid, f.packet()))
        app.request(f.propose(token, f.packet(), f.creator.value))
        app.request("""{"action":"disconnect","session":"${f.uuid}"}""")
        assertTrue(app.visit.connected)
        assertNull(app.visit.pending)
        val watch = Visit(member = null)
        val viewOnly = watch.grant()
        watch.request(f.propose(viewOnly, f.packet()))
        assertNull(watch.visit.pending)
        assertEquals(BrowserIssue.Member, watch.visit.notice)
    }

    @Test fun sessionInvalidationBeforeConsentAndDuringWalletSuppressesCompletion() = runTest {
        val waiting = Visit()
        waiting.request()
        val prompt = assertNotNull(waiting.visit.pending)
        waiting.now = prompt.expires
        waiting.visit.consent(prompt)
        assertFalse(waiting.visit.connected)
        assertTrue("error" in waiting.last)
        for (reason in 0..6) {
            val app = Visit()
            val (call, transfer) = app.review()
            assertTrue(app.visit.matches(call, transfer))
            when (reason) {
                0 -> app.current = false
                1 -> app.visit.close()
                2 -> app.visit.fail(BrowserIssue.Unavailable)
                3 -> app.visit.start(f.site.url)
                4 -> assertTrue(app.visit.historyChanged(f.site.url + "#chart"))
                5 -> app.now = call.expires
                else -> app.visit.start("https://www.orca.so")
            }
            assertFalse(app.visit.matches(call, transfer))
            app.visit.submitted(call, transfer, receipt(transfer))
            assertTrue("error" in app.last)
            assertNull(app.visit.receipt)
            assertNull(app.visit.review)
        }
    }

    @Test fun explicitDisconnectRevokesOutstandingCallAndOldCapability() = runTest {
        val app = Visit()
        val token = app.grant()
        val (call, transfer) = app.review(token)
        app.request("""{"action":"disconnect","session":"$token"}""")
        assertFalse(app.visit.connected)
        assertNull(app.visit.pending)
        assertFalse(app.visit.matches(call, transfer))
        assertEquals(3, app.replies.size)
        assertTrue(app.payload.isEmpty())
        val next = app.grant()
        assertNotEquals(token, next)
        app.request(f.propose(token, f.packet()))
        assertNull(app.visit.pending)
        assertTrue("error" in app.last)
    }

    @Test fun droppedChangedRejectedAndReframedRequestsNeverReuseReview() = runTest {
        val app = Visit()
        val token = app.grant()
        val bytes = f.packet()
        app.request(f.propose(token, bytes))
        val call = assertNotNull(app.visit.pending)
        app.visit.offer(call, f.parse(f.packet(hash = f.key(29))))
        assertNull(app.visit.review)
        assertTrue("error" in app.last)
        app.request(f.propose(token, bytes))
        assertEquals(BrowserIssue.Repeated, app.visit.notice)
        val (second, transfer) = app.review(token, f.packet(legacy = true))
        assertTrue(app.visit.matches(second, transfer))
        app.visit.reject(second, BrowserIssue.Denied)
        assertFalse(app.visit.matches(second, transfer))
        val (replayed, changed) = app.review(token, f.packet(hash = f.key(68)))
        assertFalse(app.visit.matches(replayed, changed))
        assertEquals(BrowserIssue.Repeated, app.visit.notice)
    }

    @Test fun sendHandoffRejectsChangedBytesRecipientOrRevokedDocument() = runTest {
        val app = Visit()
        val (call, transfer) = app.review()
        val request = app.visit.importedTransfer(call, transfer)
        val proposal = transfer.proposal
        assertTrue(request.current())
        assertTrue(request.matches(proposal))
        assertFalse(request.matches(proposal.copy(amountRaw = "1")))
        assertFalse(request.matches(proposal.copy(recipient = f.key(74))))
        assertEquals(f.site.host, request.origin)
        assertEquals(opensquadron.chaincore.tx.create.TransferProposal.sha256Hex(f.packet()), request.requestHash)
        val changed = app.visit.importedTransfer(call, f.parse(f.packet(hash = f.key(82))))
        assertFalse(changed.matches(proposal))
        app.visit.historyChanged(f.site.url + "#other")
        assertFalse(request.current())
        assertFalse(request.matches(proposal))
    }

    @Test fun mockNativeCompletionSharesOnlyProposalPdaIndexAndConfirmationState() = runTest {
        for (confirmed in listOf(false, true)) {
            val app = Visit()
            val (call, transfer) = app.review()
            var signed = 0
            fun mockWallet() {
                if (!app.visit.matches(call, transfer)) return
                signed++
                app.visit.submitted(call, transfer, receipt(transfer, confirmed))
            }
            mockWallet()
            mockWallet()
            assertEquals(1, signed)
            assertEquals(setOf("status", "index", "proposal"), app.payload.keys)
            assertEquals(if (confirmed) "submitted" else "pending", app.payload.getValue("status").jsonPrimitive.content)
            assertEquals(transfer.proposal.proposalAddress, app.payload.getValue("proposal").jsonPrimitive.content)
            assertEquals(transfer.proposal.index, app.payload.getValue("index").jsonPrimitive.content)
            assertNull(app.visit.pending)
            assertFalse(f.creator.value in app.last.toString())
        }
        val bad = Visit()
        val (call, transfer) = bad.review()
        bad.visit.submitted(call, transfer, ProposalReceipt(transfer.proposal.index, f.creator.value, true))
        assertTrue("error" in bad.last)
        assertNull(bad.visit.receipt)
    }

    private fun receipt(transfer: BrowserTransfer, confirmed: Boolean = true) =
        ProposalReceipt(transfer.proposal.index, transfer.proposal.proposalAddress, confirmed)
}
