package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.*
import com.opensquadron.app.feature.swap.swapTable
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.Base58
import org.junit.Test

class BrowserPaymentLookupTest {
    private val ids = PairedPayments.keys

    private fun AccountInfo.change(edit: (ByteArray) -> Unit): AccountInfo {
        val data = Base64.getDecoder().decode(dataB64)
        edit(data)
        return copy(dataB64 = Base64.getEncoder().encodeToString(data))
    }

    @Test fun twoTableWebPacketsReconstructEveryIndexPrivilegeAndBothSdkDigests() = runBlocking<Unit> {
        val site = PairedPayments.sol()
        val pair = site.rpc as PaymentPair
        pair.primarySlot = 4_000
        pair.secondSlot = 4_000
        val accounts = pair.verified(ids, 4_000)
        val tables = ids.map { accounts.swapTable(it) }
        for (variant in listOf("sol", "mixed")) {
            val wire = PairedPayments.wire(variant)
            val packet = BrowserPacket.read(wire, site.vault.address, pair, 4_000)
            val plan = assertNotNull(packet.transferLookups)
            assertEquals(ids, plan.keys)
            assertEquals(4_000L, plan.slot)
            val frame = PairedPayments.frame(variant)
            val expected = mutableListOf<LoadedAddress>()
            for (access in listOf("writable", "readonly")) {
                for (entry in frame.getValue("lookups").jsonArray) {
                    val key = entry.jsonObject.getValue("table").jsonPrimitive.content
                    val row = tables.single { it.key == key }
                    for (value in entry.jsonObject.getValue(access).jsonArray) {
                        val index = value.jsonPrimitive.int
                        expected += LoadedAddress(wire[69].toInt() + expected.size, key, index, row.addresses[index], access == "writable")
                    }
                }
            }
            assertEquals(expected, plan.positions)
            val instructions = packet.transfer(site.vault.address)
            val direct = MessageCodec.compile(site.bank.p.vault, instructions)
            val compressed = MessageCodec.compile(site.bank.p.vault, instructions, tables)
            assertEquals(frame.getValue("inlineCompactSha256").jsonPrimitive.content,
                TransferProposal.sha256Hex(MessageCodec.compact(direct)))
            assertEquals(frame.getValue("lookupCompactSha256").jsonPrimitive.content,
                TransferProposal.sha256Hex(MessageCodec.compact(compressed)))
            if (variant == "mixed") {
                val mixed = PairedPayments.mixed()
                val transfer = BrowserTransfer.parse(packet, mixed.vault, mixed.bank.scope.creator, mixed.snapshot) { keys ->
                    keys.map { mixed.bank.rows[it] }
                }
                assertEquals(mixed.bank.p, transfer.proposal)
                assertEquals(expected, transfer.lookups?.positions)
                assertEquals(0, mixed.bank.walletCalls)
            }
        }
        assertEquals(0, site.bank.walletCalls)
    }

    @Test fun allPairedRowsAreRecheckedBeforeAuthorizationAfterWalletAndNeverNeededForExecution() = runBlocking<Unit> {
        for (site in listOf(PairedPayments.sol(), PairedPayments.spl(), PairedPayments.mixed())) {
            site.offer()
            val bank = site.bank
            val pair = site.rpc as PaymentPair
            val proof = assertNotNull(site.request.lookups)
            val review = site.preview()
            assertSame(proof, review.state.draft.lookups)
            assertEquals(proof.requestHash, site.request.requestHash)
            assertContentEquals(bank.p.compactMessage(), site.transfer.compactMessage)
            assertEquals(bank.p.payments, review.proposal.payments)
            assertTrue(bank.p.innerInstructions().flatMap { it.accounts }.none { it.pubkey in proof.keys })
            val direct = MessageCodec.compile(bank.p.vault, bank.p.innerInstructions())
            assertTrue(direct.addressTableLookups.isEmpty())
            fun reads(host: String) = pair.reads.count { it.first == host && it.second.containsAll(proof.keys) }
            for (host in listOf(bank.pair.primary, bank.pair.secondary)) assertEquals(3, reads(host))
            bank.beforeAuthorization = {
                for (host in listOf(bank.pair.primary, bank.pair.secondary)) assertEquals(4, reads(host))
            }
            bank.afterSignature = {
                for (host in listOf(bank.pair.primary, bank.pair.secondary)) assertEquals(5, reads(host))
            }
            assertIs<TransferResult.Created>(site.workflow.submit(review, proof.requestHash))
            for (host in listOf(bank.pair.primary, bank.pair.secondary)) assertEquals(6, reads(host))
            assertEquals(1, bank.sent)
            assertEquals(1, bank.releases)
        }
    }

    @Test fun secondaryAtExtensionSlotCannotReachNativeReviewUntilBothBanksAdvance() = runBlocking<Unit> {
        val site = PairedPayments.sol()
        val bank = site.bank
        val pair = site.rpc as PaymentPair
        // Identical data on both endpoints. At its own bank the secondary cannot use the new entries yet.
        val extension = bank.hash.slot
        pair.primarySlot = extension + 1
        pair.secondSlot = extension
        bank.rows[ids.first()] = bank.rows[ids.first()]!!.change {
            ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putLong(12, extension)
            it[20] = 0
        }
        site.offer()
        val proof = assertNotNull(site.request.lookups)
        assertEquals(extension + 1, proof.slot)
        assertFailsWith<opensquadron.chaincore.rpc.RpcProtocolException> { site.preview() }
        assertEquals(0, bank.simulations)
        assertEquals(0, bank.walletCalls)
        assertEquals(0, bank.sent)
        assertNull(site.visit.receipt)
        pair.secondSlot = extension + 1
        proof.verify(pair.verified(proof.keys, proof.slot))
    }

    @Test fun unavailableIncompleteInactiveAndUnverifiedTablesStopBeforePaymentReview() = runBlocking<Unit> {
        val changes: List<PaymentPair.() -> Unit> = listOf(
            { bank.rows[ids.first()] = null },
            { omitSecondary = true },
            { secondSlot = primarySlot - 151 },
            { wrongNetwork = true },
            { secondary = { key, row -> if (key == ids.first()) null else row } },
            { secondary = { key, row -> if (key == ids.first()) row?.change { it[56] = 3 } else row } },
            { bank.rows[ids.first()] = bank.rows[ids.first()]!!.copy(owner = bank.scope.creator) },
            { bank.rows[ids.first()] = bank.rows[ids.first()]!!.copy(executable = true) },
            { bank.rows[ids.first()] = bank.rows[ids.first()]!!.change { it[4] = 0 } },
            { bank.rows[ids.first()] = bank.rows[ids.first()]!!.change { it[21] = 3 } },
            { bank.rows[ids.first()] = bank.rows[ids.first()]!!.change {
                ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putLong(12, primarySlot)
            } },
        )
        for (change in changes) {
            val site = PairedPayments.sol()
            val pair = site.rpc as PaymentPair
            change(pair)
            val issue = assertFailsWith<BrowserRefusal> { BrowserPacket.read(site.packet, site.vault.address, pair) }
            assertEquals(BrowserIssue.Lookup, issue.issue)
            assertEquals(0, site.bank.walletCalls)
        }
        val site = PairedPayments.sol()
        val tables = site.rpc.verified(ids, 0)
        assertFails { BrowserPacket.read(site.packet, site.vault.address) { ids.map { tables.swapTable(it) } } }
        assertFails { BrowserPacket.read(site.packet, site.vault.address, site.rpc, site.bank.hash.slot + 1) }
    }

    @Test fun rawIndicesDuplicatesPrivilegeChangesAndMixedAccountAliasesCannotChangeThePlan() = runBlocking<Unit> {
        val site = PairedPayments.sol()
        val wire = site.packet
        val finalIndex = wire[wire.lastIndex - 1]
        assertEquals(1.toByte(), wire[wire.lastIndex - 2])
        assertEquals(0.toByte(), wire.last())
        val bad = listOf(
            wire.copyOf().also { it[it.lastIndex - 1] = 127 },
            wire.copyOf().also {
                it[it.lastIndex - 2] = 0
                it[it.lastIndex - 1] = 1
                it[it.lastIndex] = finalIndex
            },
            wire.copyOf().also { Base58.publicKey(ids.first()).copyInto(it, it.size - 35) },
            wire.copyOf().also { it[it.size - 37] = it[it.size - 38] },
        )
        for (bytes in bad) {
            assertFails {
                val packet = BrowserPacket.read(bytes, site.vault.address, site.rpc)
                BrowserTransfer.parse(packet, site.vault, site.bank.scope.creator, site.snapshot) { emptyList() }
            }
        }
        val second = ids.last()
        site.bank.rows[second] = site.bank.rows[second]!!.change {
            Base58.publicKey(site.bank.p.vault).copyInto(it, 56 + finalIndex.toInt() * 32)
        }
        assertFails { BrowserPacket.read(wire, site.vault.address, site.rpc) }
        assertEquals(0, site.bank.walletCalls)
    }

    @Test fun changedMetadataEntriesOrProvidersCancelBeforeAndAfterTheWallet() = runBlocking<Unit> {
        val changes: List<PaymentPair.() -> Unit> = listOf(
            { bank.rows[ids[0]] = bank.rows[ids[0]]!!.copy(lamports = U64("4000001")) },
            { bank.rows[ids[0]] = bank.rows[ids[0]]!!.change { it[21] = 1 } },
            { bank.rows[ids[0]] = bank.rows[ids[0]]!!.change { it[56] = (it[56].toInt() xor 1).toByte() } },
            { bank.rows[ids[0]] = bank.rows[ids[0]]!!.change { it[88] = (it[88].toInt() xor 1).toByte() } },
            { bank.rows[ids[1]] = null },
            { secondary = { key, row -> if (key in ids) null else row } },
            { wrongNetwork = true },
        )
        for (change in changes) for (phase in 0..2) {
            val site = PairedPayments.sol()
            val bank = site.bank
            val pair = site.rpc as PaymentPair
            site.offer()
            if (phase == 0) {
                change(pair)
                assertFails { site.preview() }
            } else {
                val review = site.preview()
                if (phase == 1) {
                    bank.beforeAuthorization = { change(pair) }
                    assertIs<TransferResult.Stopped>(site.workflow.submit(review, site.request.requestHash))
                } else {
                    bank.afterSignature = { change(pair) }
                    assertFails { site.workflow.submit(review, site.request.requestHash) }
                }
            }
            assertNull(bank.journal)
            assertEquals(if (phase == 2) 1 else 0, bank.releases)
            assertEquals(0, bank.sent)
            assertNull(site.visit.receipt)
        }
    }

    @Test fun leavingAfterTheSignedReceiptIsSavedCannotSubmitOrStartADuplicate() = runBlocking<Unit> {
        val site = PairedPayments.sol()
        site.offer()
        val review = site.preview()
        site.bank.afterSave = { site.live = false }
        assertFailsWith<SendStop> { site.workflow.submit(review, site.request.requestHash) }
        assertFalse(site.request.current())
        assertEquals(1, site.bank.releases)
        assertEquals(0, site.bank.sent)
        val receipt = assertNotNull(site.bank.journal)
        assertNotNull(receipt.signature)
        assertNull(site.visit.receipt)
        assertFailsWith<SendStop> { site.workflow.preview(site.bank.draft, 0, site.request::matches) }
        assertEquals(0, site.bank.sent)
    }

    @Test fun packetBindingPreventsAChangedLookupFrameOrReplayedInlinePlan() = runBlocking<Unit> {
        val site = PairedPayments.sol()
        site.offer()
        val inline = SitePayments.web()
        inline.offer()
        assertEquals(site.transfer.intentId, inline.transfer.intentId)
        assertNotEquals(site.transfer.requestId, inline.transfer.requestId)
        val bank = site.bank
        assertFails {
            ImportedTransfer(bank.scope.multisig, 0, bank.scope.creator, bank.recipient, bank.asset, bank.amount,
                bank.p.compactMessage(), inline.packet, site.site.host, inline.bank.p.additional, site.request.lookups) { true }
        }
        val review = site.preview()
        assertFailsWith<SendStop> { site.workflow.submit(review, inline.request.requestHash) }
        val session = assertIs<BrowserRequest.Propose>(site.call.action).session
        site.visit.reject(site.call, BrowserIssue.Denied)
        site.receive(BrowserFixtures.propose(session, inline.packet, site.bank.p.vault))
        val pending = assertNotNull(site.visit.pending)
        site.visit.offer(pending, inline.transfer)
        assertNull(site.visit.review)
        assertEquals(BrowserIssue.Repeated, site.visit.notice)
        assertEquals(0, site.bank.sent)
        assertEquals(0, site.bank.walletCalls)
    }
}
