package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.limits.AssetChoice
import com.opensquadron.app.feature.limits.LimitDraft
import com.opensquadron.app.feature.limits.existingPrecisions
import com.opensquadron.app.feature.send.ImportedTransfer
import com.opensquadron.app.feature.send.MAX_QUOTE_AGE_MS
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.TransferWorkflow
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.wallet.SignOutcome
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.SquadronCreation
import org.junit.Test

class GovernanceWorkflowTest {
    @Test fun settingsProposalUsesFreshIndexAndDoesNotVote() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val workflow = f.workflow()
        val review = workflow.preview(f.config())
        assertEquals("1", review.state.order.index)
        assertEquals(7_005_000L.toBigInteger(), review.cost.total)
        val outcome = assertIs<GovernanceResult.Confirmed>(workflow.submit(review))
        assertTrue(outcome.signatureVerified)
        assertNotNull(outcome.attempt.proposal)
        assertEquals(1, f.broadcasts)
        assertEquals(1, f.releases)
        assertEquals(2, f.simulations)
        assertEquals(5, f.genesis)
        assertNull(f.journal)
        val recent = assertNotNull(f.snapshot(f.transfer.scope.multisig).recent).single()
        assertTrue(recent.voting && recent.isConfig && recent.record.approved.isEmpty())
    }

    @Test fun creationWithAndWithoutCollectorIncludesTwoSignaturesAndExactFees() = runBlocking<Unit> {
        for (collect in listOf(true, false)) {
            val f = GovernanceFixture()
            assertEquals(f.fees, f.programTerms())
            val w = f.workflow()
            val review = w.preview(f.creation(draft = f.form.copy(collectToVault = collect)))
            val order = assertIs<SquadronCreation>(review.state.order)
            assertEquals(if (collect) order.vault else null, order.rentCollector)
            assertEquals(10_510_000L.toBigInteger(), review.cost.total)
            val result = assertIs<GovernanceResult.Confirmed>(w.submit(review, f.signer))
            assertEquals(JournalKey.Creation(f.actor.value), result.attempt.key)
            assertNull(result.attempt.index)
            assertNull(f.journal)
            assertEquals(1, f.broadcasts)
            assertEquals(1, f.releases)
        }
    }

    @Test fun staleOrWrongTemporarySignatureNeverReachesBroadcast() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val w = f.workflow()
        val review = w.preview(f.creation())
        assertFailsWith<SendStop> { w.submit(review, CreationSigner { ByteArray(64) }) }
        assertEquals(0, f.walletCalls)
        f.tamper = true
        assertFailsWith<SendStop> { w.submit(review, f.signer) }
        assertEquals(1, f.walletCalls)
        assertEquals(0, f.broadcasts)
        assertNull(f.journal)
    }

    @Test fun providerChangesAtReauthorizationOrAfterWalletBlockReleaseOrSubmission() = runBlocking<Unit> {
        for (creating in listOf(true, false)) for (before in listOf(true, false)) {
            val f = GovernanceFixture()
            val w = f.workflow()
            val review = w.preview(if (creating) f.creation() else f.config())
            val signer = if (creating) f.signer else null
            if (before) {
                f.beforeRelease = { f.cluster = false }
                assertEquals(STOP, assertIs<GovernanceResult.Stopped>(w.submit(review, signer)).reason)
                assertEquals(0, f.releases)
            } else {
                f.afterSignature = { f.cluster = false }
                assertEquals(STOP, assertFailsWith<SendStop> { w.submit(review, signer) }.detail)
                assertEquals(1, f.releases)
            }
            assertEquals(0, f.broadcasts)
            assertNull(f.journal)
        }
    }

    @Test fun currentWalletAuthorityAmountAndCostsRecheckedAtEachBoundary() = runBlocking<Unit> {
        for (n in 0..6) {
            val f = GovernanceFixture()
            val w = f.workflow()
            val review = w.preview(if (n == 5) f.creation() else f.config())
            val mutation = {
                when (n) {
                    0 -> f.active = false
                    1 -> f.rows[f.id] = f.rosterRow(f.roster.copy(configAuthority = f.third))
                    2 -> f.rows[f.id] = f.rosterRow(f.roster.copy(transactionIndex = "1"))
                    3 -> f.now += MAX_QUOTE_AGE_MS
                    4 -> f.rows[f.actor.value] = f.transfer.account(f.actor.value, 2_000_000_000L)
                    5 -> f.rows[GovernancePda.programConfig.pubkey] = f.termsRow(1_500_001L)
                    else -> f.expired = true
                }
            }
            f.beforeRelease = { mutation() }
            assertIs<GovernanceResult.Stopped>(w.submit(review, if (n == 5) f.signer else null))
            assertEquals(0, f.releases)
            assertEquals(0, f.broadcasts)
            assertNull(f.journal)
        }
    }

    @Test fun mismatchedSimulationAndFailedPersistenceCannotReachWallet() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val w = f.workflow()
        val review = w.preview(f.config())
        f.badFee = true
        assertFailsWith<SendStop> { w.submit(review) }
        f.badFee = false
        f.wrongProposal = true
        assertFailsWith<SendStop> { w.submit(review) }
        f.wrongProposal = false
        f.badStorage = true
        assertFailsWith<SendStop> { w.submit(review) }
        assertEquals(0, f.walletCalls)
        assertEquals(0, f.broadcasts)
    }

    @Test fun walletRejectionOrOmittedReleaseCheckReturnsNoSignatureOrSubmission() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val w = f.workflow()
        val review = w.preview(f.config())
        f.wallet = SignOutcome.Declined
        assertIs<GovernanceResult.Stopped>(w.submit(review))
        assertNull(f.journal)
        f.wallet = null
        f.bypass = true
        assertFailsWith<SendStop> { w.submit(review) }
        assertNull(f.journal)
        assertEquals(0, f.broadcasts)
    }

    @Test fun interruptedWalletCallBlocksSecondAttemptUntilBothProvidersShowExpiry() = runBlocking<Unit> {
        for (creating in listOf(true, false)) {
            val f = GovernanceFixture()
            val w = f.workflow()
            val plan = if (creating) f.creation() else f.config()
            val review = w.preview(plan)
            f.wallet = SignOutcome.TimedOut(true)
            val attempt = assertIs<GovernanceResult.Pending>(w.submit(review, if (creating) f.signer else null)).attempt
            assertNull(attempt.signature)
            val restored = f.workflow()
            assertIs<GovernanceResult.Pending>(restored.reconcile(attempt))
            assertFailsWith<SendStop> { restored.preview(plan) }
            f.expired = true
            assertIs<GovernanceResult.Stopped>(restored.reconcile(attempt))
            assertNull(f.journal)
            assertEquals(1, f.walletCalls)
            assertEquals(0, f.broadcasts)
        }
    }

    @Test fun recoveryBindsCreatorPayloadAndAddressAndNeverResends() = runBlocking<Unit> {
        for (creating in listOf(true, false)) {
            val f = GovernanceFixture()
            val w = f.workflow()
            val review = w.preview(if (creating) f.creation() else f.config())
            f.result = SendResult.Failure("timeout")
            val attempt = assertIs<GovernanceResult.Pending>(w.submit(review, if (creating) f.signer else null)).attempt
            val saved = attempt.encode()
            assertFalse(saved.contains(f.other) || saved.contains(f.hash.hash))
            assertFails { GovernanceAttempt.decode(attempt.key, saved.dropLast(2)) }
            assertFails { GovernanceAttempt.decode(JournalKey.Creation(f.other), saved) }
            assertFails { GovernanceAttempt.decode(attempt.key, saved.replace(attempt.payload, "0".repeat(64))) }
            val restored = f.workflow()
            assertIs<GovernanceResult.Confirmed>(restored.reconcile(GovernanceAttempt.decode(attempt.key, saved)))
            assertFailsWith<SendStop> { restored.reconcile(attempt) }
            assertNull(f.journal)
            assertEquals(1, f.broadcasts)
        }
    }

    @Test fun limitEnumerationAndPrecisionMustRemainCurrentForProposal() = runBlocking<Unit> {
        val f = GovernanceFixture()
        f.addMint()
        val verified = mintPrecision(USD_COIN, f.rows[USD_COIN])
        val form = LimitDraft(asset = AssetChoice.USDC, amount = "1.000003", spenders = listOf(f.actor.value),
            recipients = f.payee, human = true)
        val w = f.workflow()
        val review = w.preview(f.config(form.request(verified) { f.other }))
        f.addLimit(f.limitRow(mint = USD_COIN))
        assertEquals(verified, f.existingPrecisions(f.snapshot)[USD_COIN])
        assertFailsWith<SendStop> { w.submit(review) }
        assertEquals(0, f.walletCalls)
        val fresh = w.preview(f.config(form.request(verified) { f.other }))
        f.beforeRelease = { f.addMint(decimals = 9) }
        assertIs<GovernanceResult.Stopped>(w.submit(fresh))
        assertEquals(0, f.releases)
        assertEquals(0, f.broadcasts)
    }

    @Test fun limitGrantAndRevocationEachCreateAProposalOnly() = runBlocking<Unit> {
        for (remove in listOf(true, false)) {
            val f = GovernanceFixture()
            val w = f.workflow()
            val change = if (remove) ChangeRequest(StoredConfigAction.RemoveSpendingLimit(f.addLimit().address))
                else LimitDraft(amount = "0.25", spenders = listOf(f.actor.value), human = true,
                    recipients = f.payee).request(LimitPrecision.Sol) { f.other }
            val review = w.preview(f.config(change))
            assertIs<GovernanceResult.Confirmed>(w.submit(review))
            assertEquals(if (remove) 1 else 0, f.entries.entries.size)
            assertEquals(1, f.broadcasts)
        }
    }

    @Test fun transferAndSettingsBlockEachOtherIncludingImportedSiteRequests() = runBlocking<Unit> {
        val f = GovernanceFixture()
        val t = f.transfer
        val w = f.workflow()
        val plan = f.config()
        val settings = w.preview(plan)
        var pendingConfig = false
        val send = TransferWorkflow(t, t, t, t, { true }, { t.now }, { pendingConfig })
        val dapp = ImportedTransfer(t.scope.multisig, 0, t.scope.creator, t.recipient, t.asset, t.amount,
            t.p.compactMessage(), byteArrayOf(1), "shop.example") { true }
        val transfer = dapp.preview(t.scope, t, send)
        pendingConfig = true
        assertEquals(CONFIG_PENDING, assertFailsWith<SendStop> { dapp.preview(t.scope, t, send) }.detail)
        assertEquals(CONFIG_PENDING, assertFailsWith<SendStop> { send.preview(t.draft, 0) }.detail)
        assertEquals(CONFIG_PENDING, assertFailsWith<SendStop> { send.submit(transfer) }.detail)
        pendingConfig = false
        f.pendingSend = true
        assertEquals(SEND_PENDING, assertFailsWith<SendStop> { w.preview(plan) }.detail)
        assertEquals(SEND_PENDING, assertFailsWith<SendStop> { w.submit(settings) }.detail)
        f.pendingSend = false
        val key = JournalKey.Config(f.id).key
        assertTrue(ProposalReservations.take(key))
        try {
            assertEquals(IN_PROGRESS, assertFailsWith<SendStop> { send.submit(transfer) }.detail)
            assertEquals(IN_PROGRESS, assertFailsWith<SendStop> { w.submit(settings) }.detail)
        } finally {
            ProposalReservations.release(key)
        }
        assertEquals(0, t.walletCalls)
        f.beforeRelease = {
            assertEquals(IN_PROGRESS, assertFailsWith<SendStop> { send.submit(transfer) }.detail)
        }
        assertIs<GovernanceResult.Confirmed>(w.submit(settings))
        assertEquals(0, t.sent)
    }

    @Test fun importedProposalChecksGenesisAtWalletAndImmediatelyAfterWallet() = runBlocking<Unit> {
        for (early in listOf(true, false)) {
            val f = GovernanceFixture()
            val t = f.transfer
            val rpc = object : TransferRpc by t {
                override suspend fun mainnet() = f.mainnet()
            }
            val send = TransferWorkflow(rpc, t, t, t, { true }, { t.now })
            val dapp = ImportedTransfer(t.scope.multisig, 0, t.scope.creator, t.recipient, t.asset, t.amount,
                t.p.compactMessage(), byteArrayOf(1), "shop.example") { true }
            val review = dapp.preview(t.scope, rpc, send)
            if (early) {
                t.beforeAuthorization = { f.cluster = false }
                send.submit(review)
                assertEquals(0, t.releases)
            } else {
                t.afterSignature = { f.cluster = false }
                assertFailsWith<SendStop> { send.submit(review) }
            }
            assertEquals(0, t.sent)
        }
    }
}
