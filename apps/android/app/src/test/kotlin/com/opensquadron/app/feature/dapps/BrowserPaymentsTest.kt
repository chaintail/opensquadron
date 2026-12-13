package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.*
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.wallet.SignOutcome
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.*
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Test

class BrowserPaymentsTest {
    private val f = BrowserFixtures

    @Test fun sharedWebsitePacketsReachOneWalletExactlyAsOrderedAndOnlyReturnProposalReferences() = runBlocking<Unit> {
        val hashes = mutableSetOf<String>()
        for (format in listOf("legacy", "v0")) {
            val site = SitePayments.web(format)
            site.offer()
            val bank = site.bank
            val review = site.preview()
            val request = site.request
            assertTrue(hashes.add(request.requestHash))
            assertEquals(SitePayments.lines, review.proposal.payments)
            assertEquals(4, review.proposal.innerInstructions().size)
            assertEquals(3, review.proposal.destinations.distinct().size)
            assertEquals(SitePayments.lines.first(), SitePayments.lines.last())
            assertEquals(request.requestHash, review.proposal.additional?.repeatedRequest)
            assertContentEquals(site.packet, site.transfer.requestBytes)
            assertContentEquals(site.transfer.compactMessage, review.proposal.compactMessage())
            assertEquals("pay.example.org", request.origin)
            assertEquals(0, bank.walletCalls)
            val result = assertIs<TransferResult.Created>(site.workflow.submit(review, request.requestHash))
            val p = result.attempt.proposal
            assertEquals(1, bank.walletCalls)
            assertEquals(1, bank.releases)
            assertEquals(1, bank.sent)
            assertEquals(bank.p, p)
            site.visit.submitted(site.call, site.transfer, ProposalReceipt(p.index, p.proposalAddress, true))
            val payload = site.last.getValue("payload").jsonObject
            assertEquals(setOf("status", "index", "proposal"), payload.keys)
            assertEquals("submitted", payload.getValue("status").jsonPrimitive.content)
            assertEquals(p.index, payload.getValue("index").jsonPrimitive.content)
            assertEquals(p.proposalAddress, payload.getValue("proposal").jsonPrimitive.content)
            assertFalse(request.current())
            assertNull(site.visit.review)
        }
    }

    @Test fun onlyTheExactLiveRequestCanAcknowledgeRepeatsAndOrderCannotChange() = runBlocking<Unit> {
        val site = SitePayments.web()
        site.offer()
        val bank = site.bank
        val review = site.preview()
        val key = site.request.requestHash
        val another = SitePayments.web("legacy")
        another.offer()
        assertFalse(another.request.matches(review.proposal))
        assertFailsWith<SendStop> { site.workflow.preview(bank.draft, 0) }
        assertFailsWith<SendStop> { site.workflow.submit(review) }
        assertFailsWith<SendStop> { site.workflow.submit(review, another.request.requestHash) }
        val swapped = listOf(bank.extra[1], bank.extra[0], bank.extra[2])
        assertFalse(site.request.matches(bank.p.copy(additional = AdditionalPayments.importedRepeats(swapped, key))))
        assertFalse(site.request.matches(bank.p.copy(amountRaw = "1213")))
        assertFails { bank.p.copy(additional = AdditionalPayments(bank.extra)) }
        assertFails { bank.draft.copy(additional = AdditionalPayments(bank.extra)) }
        assertFails { ImportedTransfer(bank.scope.multisig, 0, bank.scope.creator, bank.recipient, bank.asset,
            bank.amount, bank.p.compactMessage(), another.packet, site.site.host, bank.p.additional) { true } }
        site.visit.reject(site.call, BrowserIssue.Denied)
        assertFailsWith<SendStop> { site.workflow.submit(review, key) }
        assertNull(site.visit.review)
        assertEquals(0, bank.walletCalls)
    }

    @Test fun twoToFourDistinctRecipientsAndCheckedTransfersRemainOneProposal() = runBlocking<Unit> {
        for (n in 2..4) for (token in listOf(false, true)) {
            val extra = (2..n).map { TransferLine(otherPayee(it), (it * 19).toString(), token && it % 2 == 0) }
            val asset = if (token) TransferAsset.Token(USDC, 6, CreateBuilder.TOKEN_PROGRAM, false) else TransferAsset.Sol
            val site = SitePaymentFixture(TransferFixture(asset, "1", extra = extra))
            site.offer()
            val review = site.preview()
            assertNull(review.proposal.additional?.repeatedRequest)
            assertEquals(n, review.proposal.payments.size)
            assertEquals(site.bank.price, review.cost)
            assertFailsWith<SendStop> { site.workflow.submit(review, site.request.requestHash) }
            assertIs<TransferResult.Created>(site.workflow.submit(review))
            assertEquals(1, site.bank.releases)
            assertEquals(1, site.bank.sent)
        }
    }

    @Test fun repeatedSplDestinationIsCreatedOnceAndRentAndCreditsMatchAcrossBothPrograms() = runBlocking<Unit> {
        for (extended in listOf(false, true)) {
            val site = SitePayments.token(extended)
            site.offer()
            val review = site.preview()
            assertEquals(listOf(true, false, true, false), review.proposal.payments.map { it.createRecipientAccount })
            assertEquals(2, review.state.newAccounts)
            assertEquals(6, review.proposal.innerInstructions().size)
            assertEquals("4078560", review.cost.tokenRent.toString())
            assertEquals("1001924", review.proposal.totalRaw)
            assertEquals(review.proposal.destination, review.proposal.destinations.last())
            assertIs<TransferResult.Created>(site.workflow.submit(review, site.request.requestHash))
            assertEquals(1, site.bank.sent)
        }
    }

    @Test fun partialOrConflictingOwnerAndSetupEvidenceRefusesAllPayments() = runBlocking<Unit> {
        val site = SitePayments.token(true)
        val bank = site.bank
        val p = bank.p
        val keys = listOf(p.source, (p.asset as TransferAsset.Token).mint) + p.destinations.distinct()
        val rows = keys.map { bank.rows[it] }
        val first = p.destinations[0]
        val second = p.destinations[1]
        val existing = assertNotNull(rows[3])
        val bytes = Base64.getDecoder().decode(existing.dataB64)
        bytes[166] = 9
        for (bad in listOf(
            rows.dropLast(1), rows.reversed(),
            rows.toMutableList().also { it[2] = bank.tokenRow(first, p.recipient, 0L) },
            rows.toMutableList().also { it[3] = null },
            rows.toMutableList().also { it[3] = bank.tokenRow(second, p.recipient, 1L) },
            rows.toMutableList().also { it[3] = existing.copy(dataB64 = Base64.getEncoder().encodeToString(bytes)) },
        )) {
            assertFails {
                BrowserTransfer.parse(site.packet, site.vault, bank.scope.creator, site.snapshot) { asked ->
                    assertEquals(keys, asked)
                    bad
                }
            }
        }
        assertEquals(0, bank.walletCalls)
    }

    @Test fun mixedAssetsProgramsOverLimitTrailingSetupAndOtherInstructionsStopBeforeLookup() = runBlocking<Unit> {
        val sol = f.proposal().innerInstructions().single()
        val token = f.proposal(f.token()).innerInstructions().single()
        val second = f.proposal(f.token(program = CreateBuilder.TOKEN_2022_PROGRAM)).innerInstructions().single()
        val other = f.proposal(f.token().copy(mint = f.key(83))).innerInstructions().single()
        val setup = f.proposal(f.token(true)).innerInstructions().first()
        suspend fun rejected(ix: List<TransactionInstruction>, issue: BrowserIssue) {
            val failure = assertFailsWith<BrowserRefusal> {
                BrowserTransfer.parse(f.packet(instructions = ix), f.vault, f.creator, f.squad) { error("must not read accounts") }
            }
            assertEquals(issue, failure.issue)
        }
        rejected(listOf(sol, token), BrowserIssue.Mixed)
        rejected(listOf(token, sol), BrowserIssue.Mixed)
        rejected(listOf(token, second), BrowserIssue.Mixed)
        rejected(listOf(token, other), BrowserIssue.Mixed)
        rejected(List(5) { sol }, BrowserIssue.TooMany)
        rejected(listOf(token, setup), BrowserIssue.Associated)
        rejected(listOf(setup, setup, token), BrowserIssue.Associated)
        rejected(listOf(sol, TransactionInstruction(f.key(122), sol.accounts, sol.data)), BrowserIssue.Unsupported)
        val max = f.proposal(amount = "18446744073709551615").innerInstructions().single()
        assertFails { f.parse(f.packet(instructions = listOf(max, sol))) }
        val zero = TransactionInstruction(sol.programId, sol.accounts, ByteArray(12).also { it[0] = 2 })
        assertFails { f.parse(f.packet(instructions = listOf(sol, zero))) }
        val version = SitePayments.web().packet.copyOf().also { it[65] = 0x81.toByte() }
        assertFails { BrowserPacket.read(version, SitePayments.web().vault.address) }
    }

    @Test fun revokeChangedPageChangedWalletExpiryAndChangedPaymentAllStopRelease() = runBlocking<Unit> {
        val changes: List<(SitePaymentFixture) -> Unit> = listOf(
            { it.visit.close() }, { it.visit.start(it.site.url) }, { it.live = false }, { it.clock += 300_001 },
            { it.bank.active = false }, { it.bank.networkChanged = true },
            { site ->
                val line = site.bank.p.payments[2]
                site.bank.rows[line.recipient] = site.bank.account(line.recipient, 222L)
            },
        )
        for (change in changes) for (before in listOf(true, false)) {
            val site = SitePayments.web()
            site.offer()
            val review = site.preview()
            if (before) {
                site.bank.beforeAuthorization = { change(site) }
                assertIs<TransferResult.Stopped>(site.workflow.submit(review, site.request.requestHash))
            } else {
                site.bank.afterSignature = { change(site) }
                assertFailsWith<SendStop> { site.workflow.submit(review, site.request.requestHash) }
            }
            assertEquals(if (before) 0 else 1, site.bank.releases)
            assertEquals(0, site.bank.sent)
            assertNull(site.bank.journal)
            assertNull(site.visit.receipt)
        }
    }

    @Test fun failedSimulationOverflowOrBankChangeNeverEntersTheWallet() = runBlocking<Unit> {
        for (mutation in 0..4) {
            val site = if (mutation == 1) SitePayments.token() else SitePayments.web()
            site.offer()
            val bank = site.bank
            when (mutation) {
                0 -> bank.shortSecondBy = 1
                1 -> bank.omittedRent = true
                2 -> bank.badSimulation = true
                3 -> {
                    val limit = "18446744073709551615".toBigInteger() - bank.amount.toBigInteger()
                    bank.rows[bank.p.destination] = bank.account(bank.p.destination, 1).copy(lamports = U64(limit.toString()))
                }
                4 -> bank.validBlock = false
            }
            assertFailsWith<SendStop> {
                val review = site.preview()
                site.workflow.submit(review, site.request.requestHash)
            }
            assertEquals(0, bank.walletCalls)
            assertEquals(0, bank.sent)
        }
    }

    @Test fun declineAlteredBytesAndAnUnknownSendKeepTheOriginalReceiptWithoutResending() = runBlocking<Unit> {
        val site = SitePayments.web()
        site.offer()
        val review = site.preview()
        val key = site.request.requestHash
        val bank = site.bank
        bank.walletResult = SignOutcome.Declined
        assertIs<TransferResult.Stopped>(site.workflow.submit(review, key))
        assertNull(bank.journal)
        bank.walletResult = null
        bank.mutateWalletBytes = true
        assertFailsWith<SendStop> { site.workflow.submit(review, key) }
        assertNull(bank.journal)
        assertEquals(0, bank.sent)
        bank.mutateWalletBytes = false
        bank.sentResult = SendResult.Failure("offline")
        bank.statusResult = SignatureCheckResult.Unknown("offline")
        val pending = assertIs<TransferResult.Pending>(site.workflow.submit(review, key)).attempt
        assertEquals(1, bank.sent)
        val recovered = PendingTransfer.decode(pending.encode(), bank.p.multisig)
        assertEquals(key, recovered.proposal.additional?.repeatedRequest)
        assertEquals(SitePayments.lines, recovered.proposal.payments)
        assertFalse(pending.encode().contains(site.site.host))
        assertFalse(pending.encode().contains(Base64.getEncoder().encodeToString(site.packet)))
        assertFailsWith<SendStop> { site.preview() }
        bank.rows.putAll(bank.proposalRows(bank.p.copy(amountRaw = "999")))
        assertFailsWith<SendStop> { site.workflow.reconcile(recovered) }
        bank.rows.putAll(bank.proposalRows())
        assertIs<TransferResult.Created>(site.workflow.reconcile(recovered))
        assertNull(bank.journal)
        assertEquals(1, bank.sent)
    }
}
