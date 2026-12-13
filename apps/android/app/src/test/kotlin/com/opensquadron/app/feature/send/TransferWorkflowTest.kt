package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.wallet.SignOutcome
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
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal
import org.junit.Test

class TransferWorkflowTest {
    private val usdc = TransferAsset.Token(USDC, 6, Programs.TOKEN, true)

    @Test fun exactInputShortcutsAndStrictAddressQr() {
        val f = TransferFixture()
        val h = Holding(0, USDC, "18446744073709551615", 6)
        assertEquals("18446744073709551615", parseAmount("18446744073709.551615", h))
        assertEquals("18446744073709.551615", shortcut(h, 100))
        assertEquals("9223372036854.775807", shortcut(h, 50))
        assertEquals("19.99910912", shortcut(f.holding, 100))
        for (invalid in listOf("0", "", "01", "1.", "1,1", "1e3", " 1", "1\u200b", "-1", "0.0000001", "18446744073709.551616")) {
            assertFailsWith<SendStop> { parseAmount(invalid, h) }
        }
        val key = f.recipient.value
        assertEquals(f.recipient, parseRawRecipient(key))
        for (bad in listOf(" $key", "$key\n", "solana:$key?amount=5", "https://example.org/$key", Programs.SYSTEM, Programs.TOKEN)) {
            assertNull(parseRawRecipient(bad))
        }
        for (bad in listOf("", "01", "256", "-1", "+1", " 0")) assertNull(parseVaultIndex(bad))
        assertEquals(255, parseVaultIndex("255"))
        assertFailsWith<SendStop> { f.draft.copy(recipient = f.scope.vault) }
        assertFailsWith<SendStop> { f.draft.copy(memo = "⚠".repeat(41)) }
        assertFailsWith<SendStop> { f.draft.copy(memo = "to\u202eabc") }
    }

    @Test fun solAndTokenUseExactProposalAndSimulationBeforeRelease() = runBlocking<Unit> {
        for (asset in listOf(TransferAsset.Sol, usdc, usdc.copy(createRecipientAccount = false),
            usdc.copy(mint = BLOCK, program = Programs.TOKEN_2022))) {
            val f = TransferFixture(asset, memo = "July invoice")
            val workflow = f.workflow()
            val review = workflow.preview(f.draft, 0)
            assertEquals(f.p, review.proposal)
            assertEquals(f.price, review.cost)
            assertEquals(2, f.simulations)
            assertEquals(0, f.walletCalls)
            val result = assertIs<TransferResult.Created>(workflow.submit(review))
            assertTrue(result.confirmedSignature)
            assertEquals(f.p.proposalAddress, result.attempt.proposal.proposalAddress)
            assertEquals("9007199254740993", result.attempt.proposal.index)
            assertEquals(4, f.simulations)
            assertEquals(1, f.sent)
            assertNull(f.journal)
        }
    }

    @Test fun unsupportedTokenStateAndDuplicateMintNeverReachSigning() = runBlocking<Unit> {
        val t = usdc.copy(createRecipientAccount = false)
        val f = TransferFixture(t)
        val mint = f.rows.getValue(t.mint)!!
        val token = f.rows.getValue(f.p.source)!!
        assertFailsWith<SendStop> { checkMint(mint.copy(dataB64 = Base64.getEncoder().encodeToString(mint.bytes() + 1.toByte())), t) }
        assertFailsWith<SendStop> { checkMint(mint, t.copy(decimals = 7)) }
        assertFails { checkedToken(token, t, f.recipient.value) }
        assertFails { checkedToken(token.copy(owner = Address(Programs.TOKEN_2022)), t, f.p.vault) }
        val found = BalanceRead.Verified(listOf(Holding(0, "SOL", "20000000", 9), f.holding, f.holding), 1, emptySet())
        assertFailsWith<SendStop> { spendableAccounts(f.scope, found, f) }
        f.rows[f.p.destination] = f.tokenRow(f.p.destination, f.p.vault, 90L)
        assertFails { f.workflow().preview(f.draft, 0) }
        f.rows[f.p.destination] = f.tokenRow(f.p.destination, f.p.recipient, 90L, state = 2)
        assertFailsWith<SendStop> { f.workflow().preview(f.draft, 0) }
        assertEquals(0, f.walletCalls)
    }

    @Test fun changedRosterSimulationOrBlockAbortsBeforeWallet() = runBlocking<Unit> {
        val mutations = listOf<TransferFixture.() -> Unit>(
            { rows[p.multisig] = roster(true) }, { rows[p.multisig] = roster(false, permissions = 6) },
            { badSimulation = true }, { badFee = true }, { validBlock = false }, { now += MAX_QUOTE_AGE_MS },
            { active = false }, { refuseWrite = true },
            { rows[p.creator] = rows.getValue(p.creator)!!.copy(lamports = U64("500000000")) },
        )
        for (mutate in mutations) {
            val f = TransferFixture()
            val workflow = f.workflow()
            val review = workflow.preview(f.draft, 0)
            mutate(f)
            assertFailsWith<SendStop> { workflow.submit(review) }
            assertEquals(0, f.walletCalls)
            assertNull(f.journal)
        }
    }

    @Test fun checkAgainAfterWalletDelayAndBeforeBroadcast() = runBlocking<Unit> {
        val mutations = listOf<TransferFixture.() -> Unit>(
            { rows[p.multisig] = roster(true) }, { rows[p.recipient] = null },
            { validBlock = false }, { now += MAX_QUOTE_AGE_MS }, { active = false },
        )
        for (mutate in mutations) {
            val f = TransferFixture()
            f.beforeAuthorization = { mutate(f) }
            val review = f.workflow().preview(f.draft, 0)
            assertIs<TransferResult.Stopped>(f.workflow().submit(review))
            assertEquals(0, f.releases)
            assertEquals(0, f.sent)
            assertNull(f.journal)

            val g = TransferFixture()
            g.afterSignature = { mutate(g) }
            val ready = g.workflow().preview(g.draft, 0)
            assertFailsWith<SendStop> { g.workflow().submit(ready) }
            assertEquals(1, g.releases)
            assertEquals(0, g.sent)
        }
    }

    @Test fun alteredOrUncheckedWalletReturnCannotLeavePhone() = runBlocking<Unit> {
        for (skip in listOf(false, true)) {
            val f = TransferFixture()
            f.skipReleaseCheck = skip
            f.mutateWalletBytes = !skip
            val review = f.workflow().preview(f.draft, 0)
            assertFails { f.workflow().submit(review) }
            assertNull(f.journal)
            assertEquals(0, f.sent)
        }
    }

    @Test fun unknownSubmissionSurvivesRestartUntilExactProposalAppears() = runBlocking<Unit> {
        val f = TransferFixture(memo = "Never store this")
        f.sentResult = SendResult.Failure("connection lost")
        f.statusResult = SignatureCheckResult.Unknown("unknown")
        val review = f.workflow().preview(f.draft, 0)
        val saved = assertIs<TransferResult.Pending>(f.workflow().submit(review)).attempt
        assertEquals(saved, f.journal)
        assertNotNull(saved.signature)
        assertFalse(saved.encode().contains("Never store this"))
        assertFalse(saved.encode().contains(BLOCK))
        assertFails { PendingTransfer.decode(saved.encode() + " ", f.p.multisig) }
        assertFails { PendingTransfer.decode(saved.encode(), f.recipient.value) }
        assertFails { PendingTransfer.decode(saved.encode().replace(f.p.amountRaw, "20"), f.p.multisig) }
        val restart = f.workflow()
        assertIs<TransferResult.Pending>(restart.reconcile(saved))
        assertFailsWith<SendStop> { restart.preview(f.draft, 0) }
        assertFailsWith<SendStop> { restart.submit(review) }
        f.rows.putAll(f.proposalRows(f.p.copy(amountRaw = "10")))
        assertFailsWith<SendStop> { restart.reconcile(saved) }
        assertEquals(saved, f.journal)
        f.rows.putAll(f.proposalRows())
        assertFalse(assertIs<TransferResult.Created>(restart.reconcile(saved)).confirmedSignature)
        assertNull(f.journal)
        assertEquals(1, f.walletCalls)
        assertEquals(1, f.sent)
    }

    @Test fun interruptedWalletWaitsForExpiryAndAccounts() = runBlocking<Unit> {
        for (competing in listOf(false, true)) {
            val f = TransferFixture()
            f.walletResult = SignOutcome.TimedOut(requestSent = true)
            val review = f.workflow().preview(f.draft, 0)
            val saved = assertIs<TransferResult.Pending>(f.workflow().submit(review)).attempt
            assertNull(saved.signature)
            assertIs<TransferResult.Pending>(f.workflow().reconcile(saved))
            if (competing) f.rows.putAll(f.proposalRows(f.p.copy(amountRaw = "2")))
            f.expired = true
            assertIs<TransferResult.Stopped>(f.workflow().reconcile(saved))
            assertNull(f.journal)
            assertEquals(0, f.sent)
        }
    }

    @Test fun provenFailedSignatureClearsPendingOnlyWithConfirmedContext() = runBlocking<Unit> {
        val f = TransferFixture()
        f.sentResult = SendResult.Failure("unknown")
        val review = f.workflow().preview(f.draft, 0)
        val pending = assertIs<TransferResult.Pending>(f.workflow().submit(review)).attempt
        val status = SignatureStatus(assertNotNull(pending.signature), f.hash.slot, Commitment.V_confirmed, "failed")
        f.statusResult = SignatureCheckResult.FailedOnChain("failed", status.copy(slot = f.hash.slot - 1))
        assertFailsWith<SendStop> { f.workflow().reconcile(pending) }
        assertEquals(pending, f.journal)
        f.statusResult = SignatureCheckResult.FailedOnChain("failed", status)
        assertIs<TransferResult.Stopped>(f.workflow().reconcile(pending))
        assertNull(f.journal)
    }

    @Test fun browserHandoffComparesCanonicalMessageAndPreservesExactRequestIdentity() = runBlocking<Unit> {
        for (asset in listOf(TransferAsset.Sol, usdc, usdc.copy(createRecipientAccount = false))) {
            val f = TransferFixture(asset)
            val original = f.p.compactMessage()
            val raw = byteArrayOf(1, 2, 3)
            val digest = TransferProposal.sha256Hex(raw)
            fun request(origin: String = "apps.example", bytes: ByteArray = original) = ImportedTransfer(
                f.scope.multisig, 0, f.scope.creator, f.recipient, asset, f.amount, bytes, raw, origin, { f.active },
            )
            for (bad in listOf("apps.example/path", "apps.example@other.com", "https://apps.example", "аpps.example", "host#fr")) {
                assertFails { request(origin = bad) }
            }
            val r = request()
            original[0] = (original.first().toInt() xor 1).toByte()
            raw[0] = 9
            assertEquals(digest, r.requestHash)
            assertTrue(r.matches(f.p))
            assertFalse(r.matches(f.p.copy(memo = "extra")))
            assertFalse(r.matches(f.p.copy(amountRaw = "1")))
            assertFailsWith<SendStop> { request().preview(f.scope, f, f.workflow()) }
            assertEquals(0, f.simulations)
            val workflow = f.workflow(r::current)
            val review = r.preview(f.scope, f, workflow)
            f.afterSave = { f.active = false }
            assertFailsWith<SendStop> { workflow.submit(review) }
            assertFalse(r.current())
            assertEquals(0, f.sent)
        }
    }
}
