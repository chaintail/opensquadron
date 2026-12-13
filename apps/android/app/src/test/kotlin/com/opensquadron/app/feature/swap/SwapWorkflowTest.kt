package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.members.JournalKey
import com.opensquadron.app.feature.members.ProposalReservations
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.sign.SignatureCheckResult
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

class SwapWorkflowTest {
    @Test fun twoDirectionsAndARoutedBuildCreateOnlyAnActiveProposal() = runBlocking<Unit> {
        for (name in listOf("direct-1dex", "direct-1dex-reverse", "all")) {
            val f = SwapBank(name)
            val review = f.preview()
            val prepared = review.envelope.prepared()
            assertEquals(listOf("vault_transaction_create", "proposal_create"), prepared.squadsInstructions)
            assertEquals(f.base.p.creator, prepared.requiredSigners.single().value)
            assertEquals("9007199254740993", prepared.transactionIndex?.value)
            assertEquals(if (name.endsWith("-reverse")) "2039280" else "0", review.cost.tokenRent.toString())
            assertEquals("7005000", review.cost.walletCost.toString())
            val result = assertIs<SwapResult.Created>(f.workflow().submit(review))
            assertTrue(result.confirmedSignature)
            assertEquals(f.p, result.attempt.proposal)
            assertEquals(1, f.releases)
            assertEquals(1, f.sent)
            assertEquals(6, f.simulations)
            assertEquals(2, f.requests)
            assertTrue(f.mainnetCalls >= 5)
            assertNull(f.journal)
        }
    }

    @Test fun reviewedWireIsBoundToTheCreatorHashAndInstructions() = runBlocking<Unit> {
        val f = SwapBank()
        val envelope = f.preview().envelope
        val prepared = envelope.prepared()
        val intent = f.p.intent()
        assertNotNull(envelope.checkedWire(prepared, f.p.creator, intent))
        assertNull(envelope.checkedWire(prepared, f.scope.vault, intent))
        assertNull(envelope.checkedWire(prepared.copy(txB64 = "AAAA"), f.p.creator, intent))
        assertNull(envelope.checkedWire(prepared.copy(squadsInstructions = listOf("proposal_approve")), f.p.creator, intent))
        assertNull(envelope.checkedWire(prepared, f.p.creator, intent.copy(payloadHash = "0".repeat(64))))
    }

    @Test fun unknownMintProgramDecimalsAndHiddenTokenDebitsAreRefused() = runBlocking<Unit> {
        val f = SwapBank()
        val original = f.rows.toMap()
        val mint = assertNotNull(f.rows[USDC])
        val bad = mint.bytes().apply { this[44] = 7 }
        val pool = f.quote.legs.single().pool
        val extra = f.quote.swap.keys[14].pubkey.value
        for ((key, row) in listOf(
            USDC to mint.copy(owner = f.base.recipient),
            USDC to mint.copy(dataB64 = Base64.getEncoder().encodeToString(bad)),
            f.order.source to f.base.tokenRow(f.order.source, f.scope.vault, 2_000_000, 2),
            f.order.destination to f.base.tokenRow(f.order.destination, f.scope.vault, 10),
            f.p.multisig to f.base.roster(false, 2),
            f.p.multisig to f.base.roster(true),
            f.p.proposalAddress to f.base.account(f.p.proposalAddress, 1),
            pool to f.base.account(pool, 1, Programs.TOKEN),
            extra to f.base.tokenRow(extra, f.scope.vault, 1),
            extra to f.base.account(extra, 1).copy(executable = true),
        )) {
            f.rows[key] = row
            assertFails { f.preview() }
            f.rows.clear()
            f.rows.putAll(original)
        }
        assertEquals(0, f.walletCalls)
    }

    @Test fun routerLookupContentsAreIgnoredAndVerifiedTableChangesStopSigning() = runBlocking<Unit> {
        val f = SwapBank()
        val root = Json.parseToJsonElement(f.fixture).jsonObject
        val key = f.quote.tables.single()
        val fake = JsonObject(root + ("addressesByLookupTableAddress" to JsonObject(mapOf(key to JsonObject(emptyMap())))))
        val quote = parseQuote(f.order, fake.toString(), f.base.now)
        val review = f.workflow().preview(quote, f.base.hash.slot)
        assertEquals(f.p, review.proposal)
        val account = assertNotNull(f.rows[key])
        val changed = account.bytes().apply { this[4] = 1 }
        f.rows[key] = account.copy(dataB64 = Base64.getEncoder().encodeToString(changed))
        assertFails { f.workflow().submit(review) }
        assertEquals(0, f.walletCalls)
    }

    @Test fun wrongFeesDebitsAndMissingMinimumAreRefusedOnBothSides() = runBlocking<Unit> {
        for (name in listOf("direct-1dex", "direct-1dex-reverse")) {
            val f = SwapBank(name)
            f.lowOutput = true
            assertFails { f.preview() }
            f.lowOutput = false
            f.extraDebit = true
            assertFails { f.preview() }
            f.extraDebit = false
            f.badRent = true
            assertFails { f.preview() }
            f.badRent = false
            f.staleData = true
            assertFails { f.preview() }
            assertEquals(0, f.walletCalls)
        }
    }

    @Test fun expiredAndChangedRoutesNeverOpenTheWallet() = runBlocking<Unit> {
        val f = SwapBank()
        val review = f.preview()
        f.reply = sample("direct-byreal", f.order)
        assertFailsWith<SendStop> { f.workflow().submit(review) }
        f.reply = f.fixture
        f.base.now += QUOTE_MS
        assertFailsWith<SendStop> { f.workflow().submit(review) }
        assertEquals(0, f.walletCalls)
        assertNull(f.journal)
    }

    @Test fun concurrentTransferOrGovernanceProposalCannotUseTheIndex() = runBlocking<Unit> {
        val f = SwapBank()
        val review = f.preview()
        f.transferPending = true
        assertFails { f.workflow().submit(review) }
        f.transferPending = false
        f.settingsPending = true
        assertFails { f.workflow().submit(review) }
        f.settingsPending = false
        val key = JournalKey.Config(f.p.multisig).key
        assertTrue(ProposalReservations.take(key))
        try {
            assertFails { f.workflow().submit(review) }
        } finally {
            ProposalReservations.release(key)
        }
        assertEquals(0, f.walletCalls)
    }

    @Test fun storageAndBusyResponsesDoNotBroadcast() = runBlocking<Unit> {
        val f = SwapBank()
        val review = f.preview()
        f.failWrite = true
        assertFails { f.workflow().submit(review) }
        assertEquals(0, f.walletCalls)
        f.failWrite = false
        f.busy = true
        assertIs<SwapResult.Stopped>(f.workflow().submit(review))
        assertNull(f.journal)
        assertEquals(0, f.sent)
    }

    @Test fun reauthorizationChecksRosterAndCreatorBeforeActualRelease() = runBlocking<Unit> {
        for (lost in listOf(true, false)) {
            val f = SwapBank()
            val review = f.preview()
            f.beforeWallet = {
                if (lost) f.actorActive = false else f.rows[f.p.multisig] = f.base.roster(false, 2)
            }
            if (lost) assertFails { f.workflow().submit(review) }
            else assertIs<SwapResult.Stopped>(f.workflow().submit(review))
            assertEquals(0, f.releases)
            assertEquals(0, f.sent)
        }
    }

    @Test fun alteredSignaturesAndMissingReleaseEvidenceNeverBroadcast() = runBlocking<Unit> {
        for (tamper in listOf(true, false)) {
            val f = SwapBank()
            val review = f.preview()
            f.tamper = tamper
            f.fakeAuth = !tamper
            assertFails { f.workflow().submit(review) }
            assertEquals(0, f.sent)
        }
    }

    @Test fun quoteIndexWalletAndBalancesAreRecheckedAfterSigning() = runBlocking<Unit> {
        repeat(5) { variant ->
            val f = SwapBank()
            val review = f.preview()
            f.afterSign = {
                when (variant) {
                    0 -> f.actorActive = false
                    1 -> f.reply = sample("direct-byreal", f.order)
                    2 -> f.rows[f.p.multisig] = f.base.roster(true)
                    3 -> f.rows[f.scope.vault] = f.base.account(f.scope.vault, 10_000_000L)
                    else -> f.base.now += QUOTE_MS
                }
            }
            assertFails { f.workflow().submit(review) }
            assertEquals(1, f.releases)
            assertEquals(0, f.sent)
        }
    }

    @Test fun savedReceiptHasNoWireAndResumesWithNoSecondWalletOrSubmission() = runBlocking<Unit> {
        val f = SwapBank()
        val review = f.preview()
        f.sendFailure = { error("Interrupted after submission") }
        val result = assertIs<SwapResult.Pending>(f.workflow().submit(review))
        val attempt = assertNotNull(f.journal)
        assertEquals(attempt, result.attempt)
        val text = attempt.encode()
        assertTrue(attempt.signature != null)
        assertFalse(text.contains(review.envelope.prepared().txB64))
        assertFalse(text.contains(review.block.hash))
        assertEquals(attempt, PendingSwap.decode(text, f.p.multisig))
        assertFails { PendingSwap.decode(text.replace(f.p.creator, f.p.multisig), f.p.multisig) }
        assertFails { f.workflow().submit(review) }
        f.rows.putAll(f.settled())
        assertIs<SwapResult.Created>(f.workflow().reconcile(attempt))
        assertEquals(1, f.sent)
        assertEquals(1, f.walletCalls)
        assertNull(f.journal)
    }

    @Test fun otherWalletOrChangedJournalCannotClearAnEarlierAttempt() = runBlocking<Unit> {
        val f = SwapBank()
        val first = PendingSwap(f.p, f.base.hash.expires, f.base.hash.slot)
        f.journal = first
        f.base.expired = true
        val other = f.workflow(f.scope.copy(member = f.base.recipient))
        assertFails { other.reconcile(first) }
        assertEquals(first, f.journal)
        val different = first.copy(minSlot = first.minSlot - 1)
        assertFails { f.workflow().reconcile(different) }
        assertEquals(first, f.journal)
        assertIs<SwapResult.Stopped>(f.workflow().reconcile(first))
        assertNull(f.journal)
    }

    @Test fun confirmationRequiresTheCorrectSignatureAndExactOnChainPayload() = runBlocking<Unit> {
        val f = SwapBank()
        f.confirmed = false
        val attempt = assertIs<SwapResult.Pending>(f.workflow().submit(f.preview())).attempt
        val real = assertIs<SignatureCheckResult.Landed>(f.base.status(assertNotNull(attempt.signature), attempt.expires))
        f.base.statusResult = SignatureCheckResult.Landed(real.status.copy(signature = Sig(Base58.encode(ByteArray(64)))))
        f.rows.putAll(f.settled())
        assertFails { f.workflow().reconcile(attempt) }
        f.base.statusResult = real
        f.rows.putAll(f.base.proposalRows())
        assertFails { f.workflow().reconcile(attempt) }
        assertEquals(attempt, f.journal)
        f.base.statusResult = SignatureCheckResult.Expired(attempt.expires + 1, attempt.expires + 1)
        assertIs<SwapResult.Stopped>(f.workflow().reconcile(attempt))
        assertNull(f.journal)
    }

    @Test fun postJournalIdentityLossLeavesAReceiptWithoutBroadcast() = runBlocking<Unit> {
        val f = SwapBank()
        f.afterSave = { f.actorActive = false }
        assertFails { f.workflow().submit(f.preview()) }
        assertEquals(0, f.sent)
        assertNotNull(f.journal?.signature)
    }
}
