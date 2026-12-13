package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.wallet.SignOutcome
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import org.junit.Test

internal fun otherPayee(i: Int) = Base58.encode(ByteArray(32) { (i + 81).toByte() })

class MultiplePaymentsTest {
    private val usdc = TransferAsset.Token(USDC, 6, Programs.TOKEN, true)
    private fun pair(token: Boolean = false) = if (token) {
        TransferFixture(usdc, "100000000", extra = listOf(TransferLine(otherPayee(2), "1")))
    } else TransferFixture(amount = "1", extra = listOf(TransferLine(otherPayee(2), "2001000000")))

    @Test fun exactAmountsAcrossTwoAccountsCreateOneProposalWithOneWalletRequest() = runBlocking<Unit> {
        for (token in listOf(false, true)) {
            val f = pair(token)
            val workflow = f.workflow()
            val line = PaymentFields(otherPayee(2), if (token) "0.000001" else "2.001")
            val draft = formDraft(f.scope, f.holding, if (token) "100" else "0.000000001", f.recipient.value, "", listOf(line))
            assertEquals(f.draft, draft)
            assertEquals(if (token) "100.000001" else "2.001000001", draft.exact)
            val review = workflow.preview(draft, 0)
            assertEquals(f.p, review.proposal)
            assertEquals(f.price, review.cost)
            assertEquals(if (token) 1 else 0, review.state.newAccounts)
            assertEquals(if (token) 3 else 2, review.proposal.innerInstructions().size)
            assertEquals(0, f.walletCalls)
            val result = assertIs<TransferResult.Created>(workflow.submit(review))
            assertEquals(f.p, result.attempt.proposal)
            assertEquals(1, f.sent)
            assertEquals(1, f.walletCalls)
            assertEquals(1, f.releases)
            assertEquals(4, f.simulations)
            assertNull(f.journal)
        }
    }

    @Test fun fourNewAccountsReserveAllRentAndStopOnSecondCreditOrRentMismatch() = runBlocking<Unit> {
        fun four() = TransferFixture(usdc, "1", extra = (2..4).map { TransferLine(otherPayee(it), "12", true) })
        val f = four()
        val review = f.workflow().preview(f.draft, 0)
        assertEquals(4, review.state.newAccounts)
        assertEquals(4L * 2_039_280L, review.cost.tokenRent.longValueExact())
        assertEquals(8, review.proposal.innerInstructions().size)
        f.shortSecondBy = 1L
        assertFailsWith<SendStop> { f.workflow().submit(review) }
        assertEquals(0, f.walletCalls)
        val g = four()
        g.omittedRent = true
        assertFailsWith<SendStop> { g.workflow().preview(g.draft, 0) }
        assertEquals(0, g.walletCalls)
        val sol = pair()
        sol.shortSecondBy = 1L
        assertFailsWith<SendStop> { sol.workflow().preview(sol.draft, 0) }
        assertEquals(0, sol.walletCalls)
    }

    @Test fun noRoundingDuplicateOwnVaultOrOverspendingAcrossEditableRows() {
        val f = pair()
        fun draft(extra: List<PaymentFields>) =
            formDraft(f.scope, f.holding, "10", f.recipient.value, "", extra)
        val second = PaymentFields(otherPayee(2), "10")
        assertFailsWith<SendStop> { draft(listOf(second)) }
        for (bad in listOf("1e-2", "0.0000000001", "0", "01", "", "-1")) {
            assertFailsWith<SendStop> { draft(listOf(second.copy(amount = bad))) }
        }
        for (key in listOf(f.p.recipient, f.p.vault, f.p.multisig, Programs.SYSTEM, "short")) {
            assertFailsWith<SendStop> { draft(listOf(PaymentFields(key, "1"))) }
        }
        assertFailsWith<SendStop> { draft((2..5).map { PaymentFields(otherPayee(it), "1") }) }
        val fields = SendFields(lines = listOf(PaymentFields(f.p.recipient, "1"), second))
        assertTrue(fields.selectAsset(USDC).lines.all { it.amount.isEmpty() })
        assertEquals(fields.lines.map { it.recipient }, fields.selectAsset(USDC).lines.map { it.recipient })
        assertFailsWith<SendStop> { fields.selectAsset(USDC).draft(f.scope, f.holding) }
    }

    @Test fun secondOwnerMintAndAccountProgramCheckedSeparately() = runBlocking<Unit> {
        for (bad in listOf("owner", "frozen", "program", "recipient", "overflow")) {
            val f = pair(true)
            val key = f.p.destinations[1]
            val good = f.rows.getValue(key)!!
            when (bad) {
                "owner" -> f.rows[key] = f.tokenRow(key, f.p.recipient, 9L)
                "frozen" -> f.rows[key] = f.tokenRow(key, otherPayee(2), 9L, state = 2)
                "program" -> f.rows[key] = good.copy(owner = opensquadron.chaincore.model.Address(Programs.TOKEN_2022))
                "recipient" -> f.rows[otherPayee(2)] = good.copy(address = opensquadron.chaincore.model.Address(otherPayee(2)))
                "overflow" -> f.rows[key] = f.tokenRow(key, otherPayee(2), -1L)
            }
            assertFails { f.workflow().preview(f.draft, 0) }
            assertEquals(0, f.walletCalls)
        }
        for (badMint in listOf(usdc.copy(decimals = 5), usdc.copy(program = Programs.TOKEN_2022))) {
            val f = TransferFixture(badMint, "1", extra = listOf(TransferLine(otherPayee(2), "1")))
            assertFailsWith<SendStop> { f.workflow().preview(f.draft, 0) }
        }
    }

    @Test fun refusalIfSecondLineAccountWalletNetworkOrTimeChangesAtEitherBoundary() = runBlocking<Unit> {
        val mutations: List<TransferFixture.() -> Unit> = listOf(
            { rows[otherPayee(2)] = rows.getValue(otherPayee(2))!!.copy(lamports = U64("2000001")) },
            { rows[p.destinations[1]] = tokenRow(p.destinations[1], otherPayee(2), 10L) },
            { rows[p.destinations[1]] = null },
            { rows[p.destination] = tokenRow(p.destination, p.recipient, 1L) },
            { rows[p.multisig] = roster(true) },
            { active = false }, { networkChanged = true }, { now += MAX_QUOTE_AGE_MS },
        )
        for (mutate in mutations) {
            val f = pair(true)
            val first = f.workflow().preview(f.draft, 0)
            f.beforeAuthorization = { mutate(f) }
            assertIs<TransferResult.Stopped>(f.workflow().submit(first))
            assertEquals(0, f.releases)
            assertEquals(0, f.sent)
            val g = pair(true)
            val second = g.workflow().preview(g.draft, 0)
            g.afterSignature = { mutate(g) }
            assertFails { g.workflow().submit(second) }
            assertEquals(1, g.releases)
            assertEquals(0, g.sent)
            assertNull(g.journal)
        }
    }

    @Test fun interruptedProposalChecksEveryRecipientAcrossRecovery() = runBlocking<Unit> {
        val f = pair(true)
        f.sentResult = SendResult.Failure("offline")
        f.statusResult = SignatureCheckResult.Unknown("offline")
        val review = f.workflow().preview(f.draft, 0)
        val pending = assertIs<TransferResult.Pending>(f.workflow().submit(review)).attempt
        val receipt = PendingTransfer.decode(pending.encode(), f.p.multisig)
        assertEquals(pending, receipt)
        val changed = f.p.copy(additional = AdditionalPayments(listOf(TransferLine(otherPayee(3), "1"))))
        f.rows.putAll(f.proposalRows(changed))
        assertFailsWith<SendStop> { f.workflow().reconcile(receipt) }
        assertEquals(pending, f.journal)
        assertFailsWith<SendStop> { f.workflow().preview(f.draft, 0) }
        f.rows.putAll(f.proposalRows())
        val result = assertIs<TransferResult.Created>(f.workflow().reconcile(receipt))
        assertFalse(result.confirmedSignature)
        assertEquals(f.p, result.attempt.proposal)
        assertNull(f.journal)
        assertEquals(1, f.walletCalls)
        assertEquals(1, f.sent)
    }

    @Test fun walletCancellationAndImportedRequestsNeverAddPayments() = runBlocking<Unit> {
        val f = pair()
        val single = f.p.copy(additional = null)
        val request = ImportedTransfer(f.scope.multisig, 0, f.scope.creator, f.recipient, f.asset,
            f.amount, single.compactMessage(), byteArrayOf(1), "vault.example", { true })
        assertTrue(request.matches(single))
        assertFalse(request.matches(f.p))
        assertFailsWith<SendStop> { f.workflow().preview(f.draft, 0, request::matches) }
        f.walletResult = SignOutcome.Declined
        val review = f.workflow().preview(f.draft, 0)
        assertIs<TransferResult.Stopped>(f.workflow().submit(review))
        assertNull(f.journal)
        assertEquals(0, f.sent)
    }
}
