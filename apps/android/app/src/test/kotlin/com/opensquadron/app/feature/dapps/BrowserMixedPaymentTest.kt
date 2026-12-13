package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.*
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.*
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Test

/** One website operation, one wallet envelope. No network or external signer is involved. */
class BrowserMixedPaymentTest {
    private val f = BrowserFixtures
    private val usdc = TransferAsset.Token(USDC, 6, CreateBuilder.TOKEN_PROGRAM, false)
    private val other = TransferAsset.Token(f.key(51), 3, CreateBuilder.TOKEN_2022_PROGRAM, false)

    /** Token first, one later transfer in that same token, one SOL and one other mint. */
    private fun tokenFirst(legacy: Boolean = false, repeat: Boolean = false): SitePaymentFixture {
        val lines = listOf(
            TransferLine(f.key(if (repeat) 12 else 13), "1005", alternateAsset = TransferAsset.Sol),
            TransferLine(f.key(14), "700", alternateAsset = usdc),
            TransferLine(f.key(15), "2"),
        )
        fun bank(hash: String) = TransferFixture(asset = other, recipient = Address(f.key(12)),
            amount = "9007199254740991", extra = lines, mixedRequest = hash,
            repeatedRequest = hash.takeIf { repeat })
        val raw = f.packet(bank("0".repeat(64)).p, legacy = legacy)
        val bank = bank(TransferProposal.sha256Hex(raw))
        return SitePaymentFixture(bank, raw, PaymentPair(bank))
    }

    private fun AccountInfo.change(edit: (ByteArray) -> Unit): AccountInfo {
        val bytes = Base64.getDecoder().decode(dataB64)
        edit(bytes)
        return copy(dataB64 = Base64.getEncoder().encodeToString(bytes))
    }

    @Test fun desktopPacketCreditsTwoNewAccountsAndOneRepeatWithOneNativeProposal() = runBlocking<Unit> {
        val site = PairedPayments.mixed()
        site.offer()
        val bank = site.bank
        val review = site.preview()
        val p = review.proposal
        assertEquals(listOf("123456789", "1000001", "2999999", "1"), p.payments.map { it.amountRaw })
        assertEquals(listOf(false, true, true, false), p.payments.map { it.createRecipientAccount })
        assertEquals(listOf(TransferAsset.Sol, usdc, usdc, usdc), p.assets)
        assertEquals("123456789", p.totals.getValue(TransferAsset.Sol).toString())
        assertEquals("4000001", p.totals.getValue(usdc).toString())
        assertEquals("4078560", review.cost.tokenRent.toString())
        assertEquals("7005000", review.cost.walletCost.toString())
        assertEquals(6, p.innerInstructions().size)
        assertEquals(p.destinations[1], p.destinations[3])
        val digest = PairedPayments.frame("mixed").getValue("inlineCompactSha256").jsonPrimitive.content
        assertEquals(digest, p.intent().payloadHash)
        assertEquals(site.request.requestHash, p.additional?.mixedRequest)
        assertEquals(site.request.requestHash, p.additional?.repeatedRequest)
        assertFailsWith<SendStop> { site.workflow.submit(review) }
        assertFailsWith<SendStop> { site.workflow.submit(review, "1".repeat(64)) }
        assertEquals(0, bank.walletCalls)
        val result = assertIs<TransferResult.Created>(site.workflow.submit(review, site.request.requestHash))
        assertEquals(p, result.attempt.proposal)
        assertEquals(1, bank.walletCalls)
        assertEquals(1, bank.releases)
        assertEquals(1, bank.sent)
        site.visit.submitted(site.call, site.transfer, ProposalReceipt(p.index, p.proposalAddress, true))
        val payload = site.last.getValue("payload").jsonObject
        assertEquals(setOf("status", "index", "proposal"), payload.keys)
        assertEquals(p.proposalAddress, payload.getValue("proposal").jsonPrimitive.content)
        assertEquals("submitted", payload.getValue("status").jsonPrimitive.content)
        assertFalse(site.request.current())
        assertNull(bank.journal)
    }

    @Test fun legacyAndVersionZeroTokenFirstRemainPreciseAboveJavascriptSafeInteger() = runBlocking<Unit> {
        val digests = mutableSetOf<String>()
        for (legacy in listOf(true, false)) {
            val site = tokenFirst(legacy)
            val bank = site.bank
            site.offer()
            val review = site.preview()
            assertTrue(digests.add(site.request.requestHash))
            assertEquals(listOf(other, TransferAsset.Sol, usdc, other), review.proposal.assets)
            assertEquals("9007199254740993", review.proposal.totals.getValue(other).toString())
            assertEquals("700", review.proposal.totals.getValue(usdc).toString())
            assertEquals("1005", review.proposal.totals.getValue(TransferAsset.Sol).toString())
            assertNull(review.proposal.additional?.repeatedRequest)
            assertEquals(0, review.state.newAccounts)
            assertEquals("0", review.cost.tokenRent.toString())
            assertFailsWith<SendStop> { site.workflow.preview(bank.draft, 0) }
            assertFalse(review.copy(state = review.state.copy(proposal = bank.p.copy(amountRaw = "3"))).requestActive())
            assertIs<TransferResult.Created>(site.workflow.submit(review))
            assertEquals(1, bank.sent)
        }
    }

    @Test fun sameOwnerAcrossDifferentAssetsStillRequiresAcknowledgingTheExactOriginRequest() = runBlocking<Unit> {
        val site = tokenFirst(repeat = true)
        val legacy = tokenFirst(legacy = true, repeat = true)
        site.offer()
        legacy.offer()
        val review = site.preview()
        assertContentEquals(legacy.transfer.compactMessage, site.transfer.compactMessage)
        assertFalse(legacy.request.matches(review.proposal))
        assertFailsWith<SendStop> { site.workflow.submit(review, legacy.request.requestHash) }
        assertEquals(0, site.bank.walletCalls)
        assertIs<TransferResult.Created>(site.workflow.submit(review, site.request.requestHash))
        assertEquals(1, site.bank.sent)
    }

    @Test fun independentMintAuthorityPrecisionExtensionAndBothProvidersAreMandatory() = runBlocking<Unit> {
        for (case in 0..8) {
            val site = tokenFirst()
            val bank = site.bank
            val source = bank.p.sources.getValue(other)
            val pair = site.rpc as PaymentPair
            when (case) {
                0 -> bank.rows[other.mint] = assertNotNull(bank.rows[other.mint]).change { it[44] = 6 }
                1 -> bank.rows[source] = bank.tokenRow(source, f.key(71), 42L, unit = other)
                2 -> bank.rows[source] = assertNotNull(bank.rows[source]).change { it[166] = 8 }
                3 -> bank.rows[USDC] = assertNotNull(bank.rows[USDC]).copy(owner = Address(other.program))
                4 -> bank.rows[bank.p.destinations[2]] = bank.tokenRow(bank.p.destinations[2], f.key(71), 9, unit = usdc)
                5 -> pair.secondary = { key, row -> if (key == USDC) row?.copy(lamports = U64("1")) else row }
                6 -> pair.omitSecondary = true
                7 -> bank.rows[bank.p.destinations[2]] = null
                else -> bank.rows[source] = assertNotNull(bank.rows[source]).change { it[108] = 2 }
            }
            val failure = assertFails { site.offer() }
            assertFalse(failure is AssertionError, "The packet reached native review for case $case")
            assertEquals(0, bank.walletCalls)
            assertNull(site.visit.review)
        }
    }

    @Test fun rejectAggregateOverdrawAndOverflowBeforeAnyWalletCall() = runBlocking<Unit> {
        for (case in 0..2) {
            val site = PairedPayments.mixed()
            site.offer()
            val bank = site.bank
            val p = bank.p
            val key = p.sources.getValue(usdc)
            when (case) {
                0 -> bank.rows[key] = bank.tokenRow(key, p.vault, 4_000_000, unit = usdc)
                1 -> bank.rows[p.vault] = bank.account(p.vault, 123_456_789L + 890_879L)
                2 -> {
                    val full = tokenFirst()
                    full.offer()
                    val dest = full.bank.p.destinations[2]
                    full.bank.rows[dest] = assertNotNull(full.bank.rows[dest]).change { bytes ->
                        repeat(8) { bytes[64 + it] = -1 }
                    }
                    assertTrue(assertFailsWith<SendStop> { full.preview() }.detail.contains("Recipient 3"))
                    assertEquals(0, full.bank.walletCalls)
                    continue
                }
            }
            val stop = assertFailsWith<SendStop> { site.preview() }
            assertTrue(stop.detail.contains(if (case == 0) USDC else "SOL"))
            assertEquals(0, bank.walletCalls)
            assertEquals(0, bank.simulations)
        }
    }

    @Test fun simulationMustProveEveryDebitCombinedRentAndRepeatedCredit() = runBlocking<Unit> {
        for (case in 0..5) {
            val site = PairedPayments.mixed()
            site.offer()
            val bank = site.bank
            when (case) {
                0 -> bank.shortSecondBy = 1
                1 -> bank.omittedRent = true
                2 -> bank.badSimulation = true
                3 -> bank.badFee = true
                4 -> {
                    val key = bank.p.sources.getValue(usdc)
                    bank.rows[key] = bank.tokenRow(key, bank.p.vault, 60_000_000L, unit = usdc)
                }
                5 -> bank.rows[bank.p.recipient] = bank.account(bank.p.recipient, 42L)
            }
            assertFailsWith<SendStop> { site.preview() }
            assertEquals(0, bank.walletCalls)
            assertEquals(0, bank.sent)
        }
    }

    @Test fun unexpectedProgramsSetupAliasesExtraAuthorityAndFeeInstructionsCannotEnterTheReview() = runBlocking<Unit> {
        val site = PairedPayments.mixed()
        val p = site.bank.p
        val ix = p.innerInstructions()
        val unchecked = TransactionInstruction(usdc.program, ix[2].accounts, byteArrayOf(3) + ByteArray(8))
        val arbitrary = TransactionInstruction(f.key(88), ix[0].accounts, byteArrayOf(1))
        val setup = TransactionInstruction(ix[1].programId, ix[1].accounts, byteArrayOf())
        val delegate = TransactionInstruction(usdc.program, ix[2].accounts + ix[0].accounts[1], ix[2].data)
        val extraWrite = TransactionInstruction(usdc.program, ix[2].accounts.mapIndexed { i, key ->
            if (i == 1) key.copy(isWritable = true) else key
        }, ix[2].data)
        for (instructions in listOf(
            ix + arbitrary, listOf(ix[0], ix[1], unchecked), listOf(ix[0], ix[1], delegate),
            listOf(ix[0], setup, ix[2]), listOf(ix[0], ix[1], ix[4]), listOf(ix[0], ix[1], extraWrite),
            listOf(ix[0], ix[1], ix[2], ix[1], ix[2]),
        )) {
            val raw = f.packet(p, instructions = instructions)
            assertFailsWith<BrowserRefusal> {
                BrowserTransfer.parse(raw, site.vault, site.bank.scope.creator, site.snapshot) { keys ->
                    keys.map { site.bank.rows[it] }
                }
            }
        }
        assertEquals(0, site.bank.walletCalls)
    }

    @Test fun lockExpiryPageOriginAndChangedAccountsInvalidateBeforeAndAfterWallet() = runBlocking<Unit> {
        val changes: List<(SitePaymentFixture) -> Unit> = listOf(
            { it.visit.close() }, { it.visit.start(it.site.url) }, { it.live = false }, { it.clock += 300_001 },
            { it.bank.active = false }, { it.bank.now += MAX_QUOTE_AGE_MS + 1 },
            { (it.rpc as PaymentPair).wrongNetwork = true },
            { site ->
                val bank = site.bank
                val key = bank.p.sources.getValue(usdc)
                bank.rows[key] = bank.tokenRow(key, bank.p.vault, 50_000_000, unit = usdc)
            },
            { site ->
                val key = PairedPayments.keys.first()
                val row = assertNotNull(site.bank.rows[key])
                site.bank.rows[key] = row.copy(lamports = U64("1"))
            },
        )
        for (change in changes) for (before in listOf(true, false)) {
            val site = PairedPayments.mixed()
            site.offer()
            val review = site.preview()
            val bank = site.bank
            if (before) {
                bank.beforeAuthorization = { change(site) }
                assertIs<TransferResult.Stopped>(site.workflow.submit(review, site.request.requestHash))
            } else {
                bank.afterSignature = { change(site) }
                assertFailsWith<SendStop> { site.workflow.submit(review, site.request.requestHash) }
            }
            assertEquals(if (before) 0 else 1, bank.releases)
            assertEquals(0, bank.sent)
            assertNull(bank.journal)
            assertNull(site.visit.receipt)
        }
    }

    @Test fun previousSingleAndRepeatedSolReceiptEncodingsStillRecoverByteForByte() {
        for (bank in listOf(TransferFixture(), SitePayments.web().bank)) {
            val p = bank.p
            val old = buildString {
                append("""{"cluster":"solana:mainnet","multisig":"${p.multisig}","index":"${p.index}","vault":0,"creator":"${p.creator}","recipient":"${p.recipient}","amount":"${p.amountRaw}"""")
                p.additional?.let { more ->
                    append(""","repeatedRequest":"${more.repeatedRequest}","additional":[""")
                    append(more.lines.joinToString(",") { line ->
                        """{"recipient":"${line.recipient}","amount":"${line.amountRaw}","create":false}"""
                    })
                    append("]")
                }
                append(""","expires":100150,"minSlot":123456,"fee":"5000","rent":"7000000","tokenRent":"0"}""")
            }
            val text = TransferProposal.sha256Hex(old.toByteArray()) + old
            val recovered = PendingTransfer.decode(text, p.multisig)
            assertEquals(p, recovered.proposal)
            assertEquals(text, recovered.encode())
        }
    }

    @Test fun pendingStatusPersistsEveryUnitAndCannotResolveAgainstAReorderedProposal() = runBlocking<Unit> {
        val site = PairedPayments.mixed()
        site.offer()
        val bank = site.bank
        bank.sentResult = SendResult.Failure("offline")
        bank.statusResult = SignatureCheckResult.Unknown("offline")
        val pending = assertIs<TransferResult.Pending>(site.workflow.submit(site.preview(), site.request.requestHash))
        val text = pending.attempt.encode()
        val recovered = PendingTransfer.decode(text, bank.p.multisig)
        assertEquals(bank.p, recovered.proposal)
        assertFalse(text.contains(site.site.host))
        assertFalse(text.contains(Base64.getEncoder().encodeToString(site.packet)))
        assertFails { PendingTransfer.decode(text.replace(USDC, f.key(30)), bank.p.multisig) }
        assertFailsWith<SendStop> { site.preview() }
        val lines = bank.extra.toMutableList()
        java.util.Collections.swap(lines, 0, 1)
        val changed = bank.p.copy(additional = AdditionalPayments.importedMixed(lines, site.request.requestHash, true))
        bank.rows.putAll(bank.proposalRows(changed))
        assertFailsWith<SendStop> { site.workflow.reconcile(recovered) }
        assertNotNull(bank.journal)
        bank.rows.putAll(bank.proposalRows())
        assertIs<TransferResult.Created>(site.workflow.reconcile(recovered))
        assertEquals(1, bank.sent)
        assertNull(bank.journal)
    }
}
