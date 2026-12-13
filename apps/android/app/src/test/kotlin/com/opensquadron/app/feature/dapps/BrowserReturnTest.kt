package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.*
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.swap.*
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

internal object EmptySwaps : SwapJournal {
    override fun load(multisig: String): PendingSwap? = null
    override fun update(multisig: String, expected: PendingSwap?, next: PendingSwap?) = error("Read only")
}

internal fun BrowserVisit.grantForTest(): String {
    visible = true
    start(site.url)
    commit(site.url, site.url)
    var result: String? = null
    receive(site.url, site.origin, true, BrowserFixtures.connect) { result = it }
    consent(assertNotNull(pending))
    val answer = Json.parseToJsonElement(assertNotNull(result)).jsonObject.getValue("payload").jsonObject
    assertEquals(setOf("address", "publicKey", "session"), answer.keys)
    return answer.getValue("session").jsonPrimitive.content
}

private fun BrowserVisit.requestPacket(token: String, bytes: ByteArray, reply: (String) -> Unit): SiteCall {
    receive(site.url, site.origin, true, BrowserFixtures.propose(token, bytes, vault.address.value), reply)
    return assertNotNull(pending)
}

private fun BrowserVisit.finishPayment(call: SiteCall, transfer: BrowserTransfer, confirmed: Boolean = true) {
    val p = transfer.proposal
    submitted(call, transfer, ProposalReceipt(p.index, p.proposalAddress, confirmed))
}

internal suspend fun SitePaymentFixture.completePayment(pending: Boolean = false): RecentResult {
    if (pending) bank.sentResult = SendResult.Failure("unknown")
    offer()
    val ready = preview()
    assertContentEquals(transfer.compactMessage, ready.proposal.compactMessage())
    val result = workflow.submit(ready, ready.proposal.additional?.repeatedRequest?.also { assertEquals(it, request.requestHash) })
    if (pending) assertIs<TransferResult.Pending>(result) else assertIs<TransferResult.Created>(result)
    visit.finishPayment(call, transfer, !pending)
    return assertNotNull(visit.results.visible())
}

internal suspend fun SiteSwapFixture.completeSwap(pending: Boolean = false): RecentResult {
    val (call, request) = offer()
    val workflow = bank.workflow()
    val review = request.preview(workflow)
    if (pending) bank.sendFailure = { error("provider dropped reply") }
    val result = workflow.submit(review)
    if (pending) assertIs<SwapResult.Pending>(result) else assertIs<SwapResult.Created>(result)
    visit.submitted(call, request, result)
    return assertNotNull(visit.results.visible())
}

internal suspend fun SitePaymentFixture.follow(
    choice: ResultChoice,
    memory: RecentResults = visit.results,
    reader: ResultReader = ResultReader(bank, EmptySwaps),
    transport: TransferRpc = rpc,
    current: () -> Boolean = { live },
) = reader.check(choice, memory, vault, bank.scope.creator, snapshot, transport, current)

class BrowserReturnTest {
    private val f = BrowserFixtures

    @Test fun lostPaymentReplyAfterOneSubmissionStillChecksTheExactVaultTransaction() = runBlocking<Unit> {
        val data = SitePayments.web()
        val bank = data.bank
        val visit = data.visit
        val token = visit.grantForTest()
        var attempts = 0
        var delivery: String? = null
        val call = visit.requestPacket(token, data.packet) {
            attempts++
            if (visit.results.visible() != null) delivery = it
            visit.close()
            error("document is gone")
        }
        val transfer = BrowserTransfer.parse(data.packet, data.vault, bank.scope.creator, data.snapshot) { emptyList() }
        visit.offer(call, transfer)
        val request = visit.importedTransfer(call, transfer)
        val ready = request.preview(bank.scope, bank, data.workflow)
        assertContentEquals(data.packet, transfer.requestBytes)
        assertContentEquals(transfer.compactMessage, ready.proposal.compactMessage())
        val done = assertIs<TransferResult.Created>(data.workflow.submit(ready, request.requestHash))
        visit.finishPayment(call, transfer)
        visit.finishPayment(call, transfer)
        assertFalse(visit.connected)
        assertNull(visit.receipt)
        assertNull(bank.journal)
        val recent = assertNotNull(visit.results.visible())
        val p = done.attempt.proposal
        assertEquals(SiteReply.proposal(ProposalReceipt(p.index, p.proposalAddress, true)), delivery)
        assertEquals(TransferProposal.sha256Hex(transfer.compactMessage), recent.result.proof.digest)
        assertEquals(ResultRoute.Open("proposal/${p.multisig}/${p.index}"), data.follow(ResultChoice(recent)))
        assertEquals(listOf(1, 1, 1, 1), listOf(attempts, bank.walletCalls, bank.releases, bank.sent))
    }

    @Test fun lostSwapReplyAfterOriginChangeStillChecksTheExactVaultTransaction() = runBlocking<Unit> {
        val site = SiteSwapFixture()
        val bank = site.bank
        val visit = site.visit
        val wire = bank.packet()
        var attempted: String? = null
        val call = visit.requestPacket(site.session, wire) {
            if (visit.results.visible() != null) attempted = it
            visit.start("https://other.example.org/")
            error("reply port closed")
        }
        val request = bank.parseRequest(wire)
        visit.offer(call, request)
        val workflow = bank.workflow()
        val done = assertIs<SwapResult.Created>(workflow.submit(request.preview(workflow)))
        visit.submitted(call, request, done)
        assertFalse(visit.connected)
        assertNull(visit.receipt)
        assertNull(bank.journal)
        val latest = assertNotNull(visit.results.visible())
        assertEquals(request.messageDigest, latest.result.proof.digest)
        assertEquals(SiteReply.proposal(ProposalReceipt(bank.p.index, bank.p.proposalAddress, true, true)), attempted)
        val reader = ResultReader(bank.base, bank)
        suspend fun check() = reader.check(ResultChoice(latest), visit.results, bank.vault, bank.base.scope.creator,
            SitePaymentFixture(bank.base).snapshot, bank) { true }
        val requests = bank.requests
        assertEquals(ResultRoute.Open("proposal/${bank.p.multisig}/${bank.p.index}"), check())
        bank.staleData = true
        assertFails { check() }
        bank.staleData = false
        bank.rows.putAll(bank.base.proposalRows()) // Same PDAs, different program instructions.
        assertFails { check() }
        assertEquals(requests, bank.requests)
        assertEquals(listOf(1, 1, 1), listOf(bank.walletCalls, bank.releases, bank.sent))
    }

    @Test fun tabCloseReloadHistoryFailureOriginAndDisconnectEndAccessButRetainTheNativeReference() = runBlocking<Unit> {
        repeat(6) { step ->
            val frame = BrowserFixtures.Visit()
            val token = frame.grant()
            val (call, transfer) = frame.review(token)
            val visit = frame.visit
            visit.finishPayment(call, transfer)
            val entry = assertNotNull(visit.outcome(assertNotNull(visit.receipt)))
            when (step) {
                0 -> visit.close()
                1 -> visit.start(f.site.url)
                2 -> assertTrue(visit.historyChanged(f.site.url + "#failed"))
                3 -> visit.fail(BrowserIssue.Unavailable)
                4 -> visit.start("https://other.example.org/")
                else -> frame.request("""{"action":"disconnect","session":"$token"}""")
            }
            assertFalse(visit.connected)
            assertNull(visit.receipt)
            assertSame(entry, visit.results.visible())
            frame.request(f.propose(token, f.packet(hash = f.key(31))))
            assertEquals(setOf("error"), frame.last.keys)
            assertNull(visit.pending)
            assertSame(entry, visit.results.visible())
        }
    }

    @Test fun reconnectedOriginCannotReplayWithAnotherBlockhashOrReadThePreviousReference() = runBlocking<Unit> {
        val frame = BrowserFixtures.Visit()
        val (call, transfer) = frame.review()
        val memory = frame.visit.results
        frame.visit.finishPayment(call, transfer)
        val previous = assertNotNull(memory.visible())
        frame.visit.close()
        for (url in listOf(f.site.url, "https://new.example.org/")) {
            val next = BrowserVisit(assertNotNull(BrowserAddress.parse(url)), f.vault, f.creator, { true }, { 456 }, memory)
            val token = next.grantForTest()
            val wire = f.packet(hash = f.key(32))
            val responses = mutableListOf<String>()
            val repeated = next.requestPacket(token, wire) { responses.add(it) }
            val same = f.parse(wire)
            assertNotEquals(transfer.requestId, same.requestId)
            assertEquals(transfer.intentId, same.intentId)
            next.offer(repeated, same)
            assertTrue(next.duplicate)
            assertNull(next.review)
            assertFalse(next.matches(repeated, same))
            assertNull(next.receipt)
            assertTrue(responses.isEmpty())
            next.close()
            assertEquals(listOf(SiteReply.issue(BrowserIssue.Session)), responses)
            assertSame(previous, memory.visible())
        }
    }

    @Test fun aSecondSwapTabCannotReopenOrReplayTheSameProposal() = runBlocking<Unit> {
        val data = SiteSwapFixture()
        val prior = data.completeSwap()
        val memory = data.visit.results
        data.visit.close()
        val bank = data.bank
        val next = BrowserVisit(data.site, bank.vault, bank.scope.member, { true }, { 25 }, memory)
        val tx = bank.packet(block = f.key(45))
        val call = next.requestPacket(next.grantForTest(), tx) { }
        next.offer(call, bank.parseRequest(tx))
        assertTrue(next.duplicate)
        assertNull(next.swap)
        assertNull(next.receipt)
        next.reject(call, BrowserIssue.Denied)
        assertFalse(next.duplicate)
        assertSame(prior, memory.visible())
        assertEquals(1, bank.walletCalls)
        assertEquals(1, bank.sent)
    }

    @Test fun refusalExpiryLateOrMalformedRepliesCannotCreateOrReplaceAResult() = runBlocking<Unit> {
        repeat(6) { event ->
            val app = BrowserFixtures.Visit()
            val (call, transfer) = app.review()
            val visit = app.visit
            when (event) {
                0 -> visit.reject(call, BrowserIssue.Denied)
                1 -> app.now = call.expires
                2 -> visit.close()
                3 -> app.current = false
                4 -> visit.submitted(call, transfer, ProposalReceipt(transfer.proposal.index, f.key(33), true))
                else -> visit.submitted(call, transfer, ProposalReceipt(transfer.proposal.index, transfer.proposal.proposalAddress, true, true))
            }
            visit.finishPayment(call, transfer)
            assertNull(visit.results.visible())
            assertNull(visit.receipt)
        }
        val app = BrowserFixtures.Visit()
        val token = app.grant()
        val (old, first) = app.review(token)
        app.visit.finishPayment(old, first)
        val previous = assertNotNull(app.visit.results.visible())
        val (fresh, second) = app.review(token, f.packet(f.proposal(amount = "41")))
        assertNull(app.visit.receipt)
        app.visit.finishPayment(old, first)
        assertSame(fresh, app.visit.pending)
        assertSame(previous, app.visit.results.visible())
        app.visit.finishPayment(fresh, second, false)
        assertFalse(assertNotNull(app.visit.results.visible()).confirmed)
        assertEquals(0L, app.visit.results.remaining(previous))
    }

    @Test fun pendingPaymentSurvivesAProcessRestartAsOnlyAnExactSendStatusCheck() = runBlocking<Unit> {
        val data = SitePayments.web()
        val bank = data.bank
        val pending = data.completePayment(pending = true)
        assertFalse(pending.confirmed)
        data.visit.close()
        val reader = ResultReader(bank, EmptySwaps)
        val activated = assertNotNull(bank.journal)
        val journal = assertNotNull(reader.saved(data.vault, bank.scope.creator))
        val route = ResultRoute.Open("send/${bank.p.multisig}/${bank.p.vaultIndex}")
        assertEquals(route, data.follow(ResultChoice(pending, journal)))
        val restarted = RecentResults { 1 }
        bank.journal = PendingTransfer.decode(activated.encode(), bank.p.multisig)
        val restored = ResultChoice(null, assertNotNull(reader.saved(data.vault, bank.scope.creator)))
        assertFalse(restored.confirmed)
        assertEquals(route, data.follow(restored, restarted))
        assertNull(restarted.visible())
        assertEquals(activated, bank.journal)
        assertNull(reader.saved(data.vault, Address(f.key(75))))
        assertNull(reader.saved(f.vault, bank.scope.creator))
        bank.journal = activated.copy(expires = activated.expires + 1)
        assertFails { data.follow(restored, restarted) }
        bank.journal = activated.copy(proposal = activated.proposal.copy(amountRaw = "82"))
        assertFails { data.follow(ResultChoice(pending)) }
        bank.journal = null
        assertFails { data.follow(ResultChoice(pending)) }
        assertEquals(listOf(1, 1, 1), listOf(bank.walletCalls, bank.releases, bank.sent))
    }

    @Test fun pendingSwapSurvivesAProcessRestartAsOnlyAnExactSwapStatusCheck() = runBlocking<Unit> {
        val data = SiteSwapFixture()
        val bank = data.bank
        val pending = data.completeSwap(pending = true)
        assertFalse(pending.confirmed)
        data.visit.close()
        val memory = data.visit.results
        val reader = ResultReader(bank.base, bank)
        val original = assertNotNull(bank.journal)
        val member = bank.base.scope.creator
        val scope = SitePaymentFixture(bank.base).snapshot
        suspend fun check(choice: ResultChoice, history: RecentResults) =
            reader.check(choice, history, bank.vault, member, scope, bank) { true }
        assertEquals(ResultRoute.CheckSwap, check(ResultChoice(pending), memory))
        val restart = RecentResults { 2 }
        bank.journal = PendingSwap.decode(original.encode(), bank.p.multisig)
        val reread = ResultChoice(null, assertNotNull(reader.saved(bank.vault, member)))
        assertEquals(ResultRoute.CheckSwap, check(reread, restart))
        assertNull(restart.visible())
        assertNull(reader.saved(bank.vault, Address(f.key(13))))
        assertEquals(original, bank.journal)
        bank.journal = original.copy(proposal = bank.p.copy(digest = "0".repeat(64)))
        assertFails { check(reread, restart) }
        bank.journal = original.copy(proposal = bank.p.copy(vaultIndex = 1))
        assertNull(reader.saved(bank.vault, member))
        bank.journal = null
        assertFails { check(ResultChoice(pending), memory) }
        assertEquals(listOf(1, 1, 1), listOf(bank.walletCalls, bank.releases, bank.sent))
    }

    @Test fun refusalToReadAConflictingOrUnreadableJournalNeverTouchesTheSavedAttempt() = runBlocking<Unit> {
        val data = SitePayments.web()
        val bank = data.bank
        val entry = data.completePayment(pending = true)
        val original = assertNotNull(bank.journal)
        val broken = object : TransferJournal by bank {
            override fun load(multisig: String): PendingTransfer? = error("unreadable")
        }
        val conflict = object : SwapJournal by EmptySwaps {
            override fun load(multisig: String) = PendingSwap(entry.result.proof, original.expires, original.minSlot)
        }
        for (reader in listOf(ResultReader(broken, EmptySwaps), ResultReader(bank, conflict))) {
            assertFails { reader.saved(data.vault, bank.scope.creator) }
            assertFails { data.follow(ResultChoice(entry), reader = reader) }
        }
        assertEquals(original, bank.journal)
        assertEquals(1, bank.sent)
    }

    @Test fun statusChecksRejectWrongCreatorVaultSquadronRemovedMemberAndNetwork() = runBlocking<Unit> {
        val data = SitePayments.web()
        val entry = data.completePayment()
        val bank = data.bank
        val member = bank.scope.creator
        val other = Address(f.key(48))
        val reader = ResultReader(bank, EmptySwaps)
        val sameSquadOtherVault = BrowserVault(data.vault.multisig, 1, Address(SquadsPda.vault(bank.p.multisig, 1).pubkey))
        val wrongRoster = data.snapshot.copy(members = data.snapshot.members.map { it.copy(key = other) })
        suspend fun check(v: BrowserVault = data.vault, who: Address = member, squad: opensquadron.chaincore.model.SquadronSnapshot = data.snapshot) =
            reader.check(ResultChoice(entry), data.visit.results, v, who, squad, bank) { true }
        assertFails { check(sameSquadOtherVault) }
        assertFails { check(f.vault) }
        assertFails { check(who = other) }
        assertFails { check(squad = wrongRoster) }
        assertFails { check(squad = f.squad) }
        bank.networkChanged = true
        assertFails { check() }
        bank.networkChanged = false
        assertFails { data.follow(ResultChoice(entry)) { false } }
        assertEquals(1, bank.sent)
    }

    @Test fun matchingNumbersCannotSubstituteForTheOriginalCreatorProgramsOrMessageBytes() = runBlocking<Unit> {
        val data = SitePayments.web()
        val choice = ResultChoice(data.completePayment())
        val bank = data.bank
        val p = bank.p
        val correct = bank.proposalRows()
        val rows = bank.rows
        repeat(10) { mutation ->
            rows.putAll(correct)
            when (mutation) {
                0 -> rows[p.transactionAddress] = null
                1 -> rows[p.proposalAddress] = null
                2 -> rows[p.multisig] = bank.roster(false)
                3 -> rows.putAll(bank.proposalRows(p.copy(amountRaw = "42")))
                4 -> rows.putAll(bank.proposalRows(p.copy(creator = f.key(41))))
                5 -> rows[p.proposalAddress] = correct.getValue(p.proposalAddress).copy(executable = true)
                6 -> rows[p.transactionAddress] = correct.getValue(p.transactionAddress).copy(owner = Address(f.key(23)))
                7 -> rows[p.proposalAddress] = correct.getValue(p.proposalAddress).copy(slot = bank.hash.slot - 1)
                8 -> rows[p.transactionAddress] = correct.getValue(p.transactionAddress).copy(address = Address(f.key(22)))
                else -> rows[p.multisig] = null
            }
            assertFails("mutation $mutation") { data.follow(choice) }
        }
        rows.putAll(correct)
        assertEquals(ResultRoute.Open("proposal/${p.multisig}/${p.index}"), data.follow(choice))
        assertEquals(1, bank.sent)
    }

    @Test fun aDelayedProofCannotOutliveForegroundMembershipOrTheMonotonicDeadline() = runBlocking<Unit> {
        val data = SitePayments.web()
        val entry = data.completePayment()
        val choice = ResultChoice(entry)
        val memory = data.visit.results
        data.clock = entry.started + 899_999
        assertEquals(1L, memory.remaining(entry))
        var release = false
        val delayed = object : TransferRpc by data.bank {
            override suspend fun verified(addresses: List<String>, minSlot: Long): Accounts =
                data.bank.verified(addresses, minSlot).also {
                    if (release) data.clock++ else data.live = false
                }
        }
        assertFails { data.follow(choice, transport = delayed) }
        data.live = true
        release = true
        assertFails { data.follow(choice, transport = delayed) }
        assertNull(memory.visible())
        data.visit.expire(assertNotNull(data.visit.receipt))
        assertNull(data.visit.receipt)
        data.clock = entry.started
        assertNull(memory.visible())
        assertEquals(1, data.bank.sent)
    }

    @Test fun dismissalKeepsReplayProtectionAndScopeOrClockResetDiscardsTheOldCard() = runBlocking<Unit> {
        repeat(6) { event ->
            val frame = BrowserFixtures.Visit()
            val (call, transfer) = frame.review()
            val visit = frame.visit
            visit.finishPayment(call, transfer)
            val memory = visit.results
            val recent = assertNotNull(memory.visible())
            memory.retain(f.creator, f.squad.multisig, f.vault)
            assertSame(recent, memory.visible())
            when (event) {
                0 -> memory.retain(null, null)
                1 -> memory.retain(Address(f.key(14)), f.squad.multisig)
                2 -> memory.retain(f.creator, Address(f.key(24)))
                3 -> memory.retain(f.creator, f.squad.multisig, f.choices.last())
                4 -> frame.now = recent.started - 1
                else -> memory.hide(recent)
            }
            assertNull(memory.visible())
            assertEquals(event == 5, memory.repeated(f.vault, f.creator, transfer.intentId))
            frame.now = recent.started + 900_000
            assertNull(memory.visible())
            assertFalse(memory.repeated(f.vault, f.creator, transfer.intentId))
        }
    }

    @Test fun bothProviderMixedPaymentLookupsLeadToTheirExactCanonicalProposalOnly() = runBlocking<Unit> {
        for (data in listOf(PairedPayments.sol(), PairedPayments.spl(), PairedPayments.mixed())) {
            val choice = ResultChoice(data.completePayment())
            val p = data.bank.p
            assertEquals(TransferProposal.sha256Hex(p.compactMessage()), choice.result.proof.digest)
            data.visit.close()
            val pair = data.rpc as PaymentPair
            pair.reads.clear()
            assertEquals(ResultRoute.Open("proposal/${p.multisig}/${p.index}"), data.follow(choice))
            val keys = listOf(p.multisig, p.transactionAddress, p.proposalAddress)
            assertEquals(setOf(pair.pair.primary to keys, pair.pair.secondary to keys), pair.reads.toSet())
            pair.wrongNetwork = true
            assertFails { data.follow(choice) }
            pair.wrongNetwork = false
            pair.omitSecondary = true
            assertFails { data.follow(choice) }
            pair.omitSecondary = false
            pair.secondary = { key, row -> if (key == p.proposalAddress) null else row }
            assertFails { data.follow(choice) }
            assertEquals(1, data.bank.sent)
        }
    }
}
