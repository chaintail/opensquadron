package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.PaymentAsset
import com.opensquadron.app.feature.assets.TETHER_MINT
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.swap.SWAP_PENDING
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

/** Synthetic paired providers plus the existing unsigned simulator. No user wallet or RPC. */
internal class PaymentLinkRig {
    val f = HoldingsFixture(creator = Address(Base58.encode(ByteArray(32) { 23 })))
    val bank = TransferFixture(f.token, "2000000", vectorActor = f.creator, tokenBalance = 4_000_000)
    val uri = "solana:" + f.recipient.value + "?label=SOL&message=Order+42&amount=2.000000&spl-token=" + USDC
    var active = true
    var pending = false
    var walletAttempts = 0
    init {
        bank.rows.forEach { (key, info) ->
            val account = requireNotNull(info)
            f.rows[key] = HoldingsFixture.Row(account.owner.value, account.bytes(), account.lamports().toLong())
        }
        f.hints.getOrPut(f.program) { mutableListOf() }.add(f.ata)
        f.add(f.other, 8_000_000)
        f.slot = { maxOf(12_000L, it.floor ?: 0L) }
    }
    private val rpc = object : TransferRpc by bank {
        override val pair = f.pair
        override suspend fun mainnet() = f.rpc.mainnet()
        override suspend fun verified(addresses: List<String>, minSlot: Long) = f.rpc.verified(addresses, minSlot)
    }
    val workflow = TransferWorkflow(rpc, TransferWallet { _, _, _ ->
        walletAttempts++
        error("A payment link must never invoke a wallet")
    }, bank, bank, { active && it == f.scope }, pendingSwap = { pending })

    fun untouched(simulations: Int = 0) {
        assertEquals(0, walletAttempts + bank.walletCalls + bank.sent + bank.releases)
        assertNull(bank.journal)
        assertEquals(simulations, bank.simulations)
    }
}

class PaymentLinkTest {
    private fun input(f: HoldingsFixture, terms: String, owner: String = f.recipient.value) =
        assertIs<RecipientInput.Request>(captureRecipient("solana:$owner?$terms"))

    @Test fun exactCopyUsesPairedAssociatedSourceAndProducesTheOrdinaryUnsignedMessage() = runBlocking {
        for (mint in listOf(USDC, TETHER_MINT)) {
            val f = HoldingsFixture(mint = mint, vaultIndex = 3)
            f.add(f.ata, 9_007_199_254_740_993L)
            f.add(f.other, 8_000_000)
            val balances = f.balances()
            val funds = balances.assets.single { it.mint == mint }
            val terms = input(f, "message=Unverified&label=SOL&amount=9007199254.740993&spl-token=$mint")
            val initial = SendFields(mint, listOf(PaymentFields(f.other, "1", 7)), "Original memo")
            val calls = f.calls.size
            val offer = PaymentOffer.check(terms, f.scope, balances, initial, funds)
            assertEquals(calls, f.calls.size)
            assertTrue(offer.replaces)
            assertEquals(f.ata, offer.source)
            val fresh = f.balances()
            val adopted = offer.copyAfter(fresh)
            assertNotSame(initial, adopted)
            assertEquals("1", initial.lines.single().amount)
            assertEquals(7L, adopted.payment?.lineId)
            assertTrue(assertNotNull(adopted.payment).current(fresh))
            assertEquals("Original memo", adopted.memo)
            assertFalse(adopted.toString().contains("Unverified"))
            assertEquals(4, f.calls.count { it.second == "getGenesisHash" })
            assertFalse(f.requests.any { f.recipient.value in it.keys })
            val draft = adopted.draft(f.scope, funds)
            val manual = formDraft(f.scope, funds, "9007199254.740993", f.recipient.value, "Original memo")
            assertEquals(manual, draft)
            val reviewed = f.rpc.transferState(draft, fresh.minSlot).proposal
            val expected = f.rpc.transferState(manual, fresh.minSlot).proposal
            assertContentEquals(expected.compactMessage(), reviewed.compactMessage())
            assertEquals(f.ata, reviewed.source)
            assertEquals("9007199254740993", reviewed.totalRaw)
            assertEquals("Original memo", reviewed.memo)
            assertEquals(f.recipient.value, reviewed.payments.single().recipient)
            assertNull(adopted.selectAsset("SOL").payment)
        }
    }

    @Test fun nativeReserveAndAbsentAmountsAreHandledWithoutRetainingOldValues() = runBlocking {
        val f = HoldingsFixture(native = 890_881)
        val balances = f.balances()
        val funds = balances.assets.single()
        val previous = SendFields(lines = listOf(PaymentFields(f.other, "1")), memo = "Member")
        fun offer(query: String) = PaymentOffer.check(input(f, query), f.scope, balances, previous, funds)
        assertEquals(INSUFFICIENT, assertFailsWith<SendStop> { offer("amount=0.000000002") }.detail)
        val smallest = offer("amount=0.000000001")
        assertEquals(f.vault, smallest.source)
        val copy = smallest.copyAfter(f.balances())
        assertEquals("1", copy.draft(f.scope, funds).amount)
        val without = offer("label=Untrusted&message=Missing")
        val next = without.copyAfter(f.balances())
        assertEquals(f.recipient.value, next.lines.single().recipient)
        assertEquals("", next.lines.single().amount)
        assertEquals("Member", next.memo)
        assertFailsWith<SendStop> { next.draft(f.scope, funds) }
        val stale = balances.copy(minSlot = 13_000, nativeSlot = 11_999)
        assertFailsWith<SendStop> { smallest.copyAfter(stale) }
        assertFalse(assertNotNull(copy.payment).current(stale))
    }

    @Test fun noNetworkOrAssetFallbackAndNoSelfTransfersOrSilentListReplacement() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000)
        val balances = f.balances()
        val funds = balances.assets.single { it.mint == f.mint }
        val fields = SendFields(f.mint)
        val query = "amount=2&spl-token=" + f.mint
        fun offer(request: RecipientInput.Request = input(f, query), now: SendBalances = balances,
                  edit: SendFields = fields, scope: SendScope = f.scope) =
            PaymentOffer.check(request, scope, now, edit, funds)
        assertFailsWith<SendStop> { offer(input(f, "amount=2")) }
        assertFailsWith<SendStop> { offer(input(f, "amount=2&spl-token=$TETHER_MINT")) }
        assertFailsWith<SendStop> { offer(edit = fields.copy(mint = "SOL")) }
        assertFailsWith<SendStop> { offer(edit = fields.copy(lines = listOf(PaymentFields(), PaymentFields(id = 1)))) }
        assertFailsWith<SendStop> { offer(scope = f.scope.copy(vaultIndex = 1)) }
        assertFailsWith<SendStop> { offer(scope = f.scope.copy(creator = f.recipient)) }
        assertFailsWith<SendStop> { offer(now = balances.copy(mainnetScope = null)) }
        assertFailsWith<SendStop> { offer(now = balances.copy(sources = emptyMap())) }
        assertFailsWith<SendStop> { offer(now = balances.copy(assets = balances.assets + funds)) }
        assertEquals(INSUFFICIENT, assertFailsWith<SendStop> { offer(input(f, "amount=4.000001&spl-token=$USDC")) }.detail)
        for (key in listOf(f.vault, f.ata, f.multisig.value)) assertFailsWith<SendStop> { offer(input(f, query, key)) }
        val feePayer = input(f, "amount=1", f.creator.value)
        assertFailsWith<SendStop> {
            PaymentOffer.check(feePayer, f.scope, balances, SendFields(), balances.assets.single { it.mint == "SOL" })
        }
        assertEquals(PaymentAsset.USDC, offer().request.asset)
    }

    @Test fun rollbackOrSourceDriftEvenAboveTheRequestedValueRequiresReopening() = runBlocking {
        val f = HoldingsFixture()
        f.add(f.ata, 4_000_000)
        f.add(f.other, 8_000_000)
        val balances = f.balances()
        val funds = balances.assets.single { it.mint == f.mint }
        val terms = input(f, "amount=1&spl-token=$USDC")
        val offer = PaymentOffer.check(terms, f.scope, balances, SendFields(USDC), funds)
        val proof = balances.sources.getValue(USDC)
        assertFailsWith<SendStop> { offer.copyAfter(balances) }
        for (bad in listOf(proof.copy(invalid = true), proof.copy(mintSupported = false),
            proof.copy(verifiedSlot = proof.verifiedSlot - 1), proof.copy(verifiedSlot = proof.verifiedSlot + 2_000),
            proof.copy(associated = Address(f.other)), proof.copy(vault = f.recipient),
            proof.copy(decimals = 5), proof.copy(program = Programs.TOKEN_2022))) {
            val next = balances.copy(minSlot = balances.minSlot + 1_000, sources = mapOf(USDC to bad))
            assertFailsWith<SendStop> { offer.copyAfter(next) }
        }
        assertFailsWith<SendStop> { offer.copyAfter(balances.copy(mainnetScope = f.scope.copy(creator = f.recipient))) }
        val origin = offer.copyAfter(f.balances())
        f.add(f.ata, 3_500_000, visible = false)
        val changed = f.balances()
        assertFailsWith<SendStop> { offer.copyAfter(changed) }
        assertFalse(assertNotNull(origin.payment).current(changed))
        assertFailsWith<SendStop> { origin.draft(f.scope, changed.assets.single { it.mint == USDC }) }
        f.rows.getValue(f.ata).bytes[108] = 2
        val frozen = f.balances()
        assertFailsWith<SendStop> { offer.copyAfter(frozen) }
        assertFalse(assertNotNull(origin.payment).current(frozen))
    }

    @Test fun bothProvidersMustStillBeOnMainnetAtCopyAndNoRecipientIsQueried() = runBlocking {
        val rig = PaymentLinkRig()
        val f = rig.f
        val balances = f.balances()
        val offer = PaymentOffer.check(assertIs<RecipientInput.Request>(captureRecipient(rig.uri)), f.scope,
            balances, SendFields(USDC), balances.assets.single { it.mint == USDC })
        f.genesis = { "devnet" }
        assertFailsWith<SendStop> { offer.copyAfter(rig.workflow.recheckPayment(f.scope) { f.balances() }) }
        f.genesis = { if (it == f.pair.secondary) "devnet" else MAINNET_GENESIS }
        val refusal = assertFailsWith<SendStop> { rig.workflow.recheckPayment(f.scope) { f.balances() } }
        assertEquals(STOP, refusal.detail)
        assertFalse(f.requests.any { f.recipient.value in it.keys })
        rig.untouched()
    }

    @Test fun membershipAndCompetingProposalLocksAreCheckedOnBothSidesOfReload() = runBlocking {
        val rig = PaymentLinkRig()
        val f = rig.f
        rig.active = false
        assertFailsWith<SendStop> { rig.workflow.recheckPayment(f.scope) { error("Read after lock") } }
        rig.active = true
        assertFailsWith<SendStop> {
            rig.workflow.recheckPayment(f.scope) { f.balances().also { rig.active = false } }
        }
        rig.active = true
        rig.pending = true
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> {
            rig.workflow.recheckPayment(f.scope) { error("Read during proposal") }
        }.detail)
        rig.pending = false
        assertEquals(SWAP_PENDING, assertFailsWith<SendStop> {
            rig.workflow.recheckPayment(f.scope) { f.balances().also { rig.pending = true } }
        }.detail)
        rig.untouched()
    }
}
