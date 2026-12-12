package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.swap.*
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test

class BrowserSwapVisitTest {
    @Test fun exactSessionAndProposalReceiptOnlyAndUncertainSubmissionCannotRepeat() = runBlocking<Unit> {
        for (confirmed in listOf(true, false)) {
            val f = SiteSwapFixture()
            val (call, request) = f.offer()
            val bank = f.bank
            val workflow = bank.workflow()
            val review = request.preview(workflow)
            if (!confirmed) bank.sendFailure = { error("provider dropped the response") }
            val result = workflow.submit(review)
            if (confirmed) assertIs<SwapResult.Created>(result) else assertIs<SwapResult.Pending>(result)
            f.visit.submitted(call, request, result)
            val answer = f.last.getValue("payload").jsonObject
            assertEquals(setOf("status", "index", "proposal"), answer.keys)
            assertEquals(if (confirmed) "submitted" else "pending", answer.getValue("status").jsonPrimitive.content)
            assertEquals(bank.p.index, answer.getValue("index").jsonPrimitive.content)
            assertEquals(bank.p.proposalAddress, answer.getValue("proposal").jsonPrimitive.content)
            assertTrue(assertNotNull(f.visit.receipt).swap)
            assertFalse(f.visit.matches(call, request))
            f.request(bank.packet())
            assertEquals(BrowserIssue.Repeated, f.visit.notice)
            val differentHash = bank.packet(block = BrowserFixtures.key(48))
            f.request(differentHash)
            val next = assertNotNull(f.visit.pending)
            f.visit.offer(next, bank.parseRequest(differentHash))
            assertEquals(BrowserIssue.Repeated, f.visit.notice)
            if (!confirmed) {
                assertNotNull(workflow.pending()?.signature)
                assertFails { workflow.submit(review) }
            }
            assertEquals(1, bank.releases)
            assertEquals(1, bank.sent)
        }
    }

    @Test fun separateActionDeclinesAndRevokesBeforeAnyQuoteOrWallet() = runBlocking<Unit> {
        val f = SiteSwapFixture()
        val (call, request) = f.offer()
        assertTrue(f.visit.declineForSeparateSwap(call, request))
        assertFalse(f.visit.connected)
        assertNull(f.visit.pending)
        assertNull(f.visit.swap)
        assertTrue("error" in f.last)
        assertFalse(f.visit.declineForSeparateSwap(call, request))
        assertFails { request.preview(f.bank.workflow()) }
        assertEquals(0, f.bank.requests)
        assertEquals(0, f.bank.walletCalls)
        f.request(f.bank.packet())
        assertTrue("error" in f.last)
    }

    @Test fun receiptMustMatchTheEntireReviewedMessageAndActiveWindow() = runBlocking<Unit> {
        repeat(4) { mutation ->
            val f = SiteSwapFixture()
            val (call, request) = f.offer()
            val p = f.bank.p
            val changed = when (mutation) {
                0 -> p.copy(digest = "a".repeat(64))
                1 -> p.copy(vaultIndex = 1)
                2 -> p.copy(creator = BrowserFixtures.key(9))
                else -> p.also { f.visit.close() }
            }
            val receipt = PendingSwap(changed, f.bank.base.hash.expires, f.bank.base.hash.slot)
            f.visit.submitted(call, request, SwapResult.Pending(receipt))
            assertNull(f.visit.receipt)
            assertTrue("error" in f.last)
            assertNull(f.visit.swap)
        }
    }

    @Test fun navigationLockRotationSessionExpiryAndWalletChangeRevokeDelayedSignatures() = runBlocking<Unit> {
        repeat(9) { variant ->
            val f = SiteSwapFixture()
            val (call, request) = f.offer()
            val bank = f.bank
            val workflow = bank.workflow()
            val ready = request.preview(workflow)
            bank.afterSign = {
                when (variant) {
                    0 -> f.visit.close() // Tab exited, composition disposed or rotated.
                    1 -> f.visit.start("https://www.orca.so/") // Cross-site redirect.
                    2 -> f.visit.historyChanged(f.site.url + "#changed")
                    3 -> f.visit.start(f.site.url) // Replacement document with identical origin.
                    4 -> f.current = false // Changed wallet, vault, settings or app lock.
                    5 -> f.now = call.expires
                    6 -> f.visit.fail(BrowserIssue.WebView)
                    7 -> f.receive("""{"action":"disconnect","session":"${f.session}"}""")
                    else -> f.visit.commit("https://kamino.com/", "https://kamino.com/")
                }
            }
            assertFails { workflow.submit(ready) }
            assertEquals(1, bank.releases)
            assertEquals(0, bank.sent)
            assertFalse(f.visit.matches(call, request))
            // An abandoned review cannot erase the owning wallet’s reservation.
            assertNull(assertNotNull(bank.journal).signature)
        }
    }

    @Test fun reauthorizationAfterLosingTheGrantCannotReleaseBytes() = runBlocking<Unit> {
        val f = SiteSwapFixture()
        val (_, request) = f.offer()
        val workflow = f.bank.workflow()
        val ready = request.preview(workflow)
        f.bank.beforeWallet = { f.visit.close() }
        assertFails { workflow.submit(ready) }
        assertEquals(0, f.bank.releases)
        assertEquals(0, f.bank.sent)
    }

    @Test fun changedFeesLiquidityBlockHeightAndSimulatedEffectsStopBroadcast() = runBlocking<Unit> {
        repeat(7) { change ->
            val f = SiteSwapFixture()
            val (_, request) = f.offer()
            val bank = f.bank
            val workflow = bank.workflow()
            val ready = request.preview(workflow)
            bank.afterSign = {
                when (change) {
                    0 -> bank.badRent = true
                    1 -> bank.lowOutput = true
                    2 -> bank.extraDebit = true
                    3 -> bank.base.validBlock = false
                    4 -> bank.staleData = true
                    5 -> bank.reply = sample("direct-byreal", bank.order)
                    else -> {
                        val account = bank.quote.swap.keys[15].pubkey.value
                        val row = assertNotNull(bank.rows[account])
                        val insufficient = row.bytes().apply { fill(0, 64, 72) }
                        bank.rows[account] = row.copy(dataB64 = Base64.getEncoder().encodeToString(insufficient))
                    }
                }
            }
            assertFails { workflow.submit(ready) }
            assertEquals(0, bank.sent)
            assertEquals(1, bank.releases)
            assertNull(bank.journal)
        }
    }

    @Test fun changedReserveAuthorityTickArrayAndObservationAreNotMarketEvidence() = runBlocking<Unit> {
        for ((name, offset) in listOf("all" to 4, "direct-byreal" to 7, "routed" to 10, "routed-reverse" to 3)) {
            val f = SwapBank(name)
            val request = f.parseRequest()
            val key = f.quote.swap.keys[(if (name == "all") 12 else 10) + offset].pubkey.value
            val row = assertNotNull(f.rows[key])
            val bytes = row.bytes()
            val at = when (offset) {
                3 -> 201
                10 -> 40
                else -> 32
            }
            bytes[at] = (bytes[at].toInt() xor 1).toByte()
            f.rows[key] = row.copy(dataB64 = Base64.getEncoder().encodeToString(bytes))
            assertFails { request.preview(f.workflow()) }
            assertEquals(0, f.walletCalls)
            assertEquals(0, f.sent)
        }
    }
}
