package com.opensquadron.app.feature.dapps

import java.util.Base64
import kotlin.test.*
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.wire.*
import org.junit.Test

class BrowserTransactionTest {
    private val f = BrowserFixtures

    @Test fun bothVersionsBindExactCompactIntentAndFullUnsignedPacket() = runTest {
        val proposal = f.proposal(amount = "18446744073709551615")
        val legacy = f.parse(f.packet(proposal, legacy = true))
        val packet = f.packet(proposal)
        val v0 = f.parse(packet)
        assertEquals(proposal, v0.proposal)
        assertContentEquals(proposal.compactMessage(), legacy.compactMessage)
        assertEquals(legacy.intentId, v0.intentId)
        assertNotEquals(legacy.requestId, v0.requestId)
        packet.fill(0)
        v0.compactMessage.fill(0)
        v0.requestBytes.fill(0)
        assertContentEquals(proposal.compactMessage(), v0.compactMessage)
        assertContentEquals(f.packet(proposal), v0.requestBytes)
    }

    @Test fun requiresCurrentMembershipAndPermissionForThisVault() = runTest {
        val bytes = f.packet()
        val removed = f.squad.copy(members = f.squad.members.filterNot { it.key == f.creator })
        val demoted = f.squad.copy(members = f.squad.members.map { it.copy(initiate = false) })
        val changed = f.squad.copy(vaults = f.squad.vaults.drop(1))
        listOf(removed, demoted, changed).forEach { assertFails { f.parse(bytes, snapshot = it) } }
        assertFails { f.parse(bytes, member = Address(f.key(89))) }
    }

    @Test fun noncanonicalSignedPrivilegedMalformedOrTruncatedPacketsFail() = runTest {
        val bytes = f.packet()
        fun changed(index: Int, value: Int) = bytes.copyOf().also { it[index] = value.toByte() }
        val bad = listOf(
            changed(0, 2), changed(1, 1), changed(64, 4), changed(65, 129), changed(66, 2), changed(67, 1),
            changed(68, 0), changed(68, 2), changed(69, 127), changed(70, bytes[70].toInt() xor 1),
            bytes.copyOf().also { it.copyInto(it, 102, 70, 102) }, // duplicate key
            bytes.copyOf().also { it.fill(0, it.size - 9, it.size - 1) }, // zero amount
            changed(bytes.lastIndex, 1), // lookup count
            byteArrayOf(0x81.toByte(), 0) + bytes.copyOfRange(1, bytes.size),
            byteArrayOf(-1, -1, 4), bytes + 0.toByte(), bytes.copyOf(1233),
        )
        bad.forEachIndexed { i, malformed -> assertFails("Mutation $i") { f.parse(malformed) } }
        listOf(0, 1, 65, 70, 105, bytes.lastIndex).forEach { assertFails { f.parse(bytes.copyOf(it)) } }
    }

    @Test fun unsupportedInstructionsUnverifiedLookupTablesAndAdditionalSignersAreRefused() = runTest {
        val proposal = f.proposal()
        val send = proposal.innerInstructions().single()
        val extra = TransactionInstruction(f.key(109), send.accounts, byteArrayOf(1))
        val key = send.accounts.last().copy(isSigner = true)
        val signer = TransactionInstruction(send.programId, listOf(send.accounts.first(), key), send.data)
        val readonly = TransactionInstruction(send.programId, send.accounts.map { it.copy(isWritable = false) }, send.data)
        listOf(List(5) { send }, listOf(extra, send), listOf(extra), listOf(signer), listOf(readonly))
            .forEach { ix -> assertFails { f.parse(f.packet(instructions = ix)) } }
        val lookup = AddressLookupTable(f.key(78), listOf(proposal.recipient))
        val bytes = SolanaWire.v0(proposal.vault, f.key(56), listOf(send), listOf(lookup)).wire
        assertFails { f.parse(bytes) }
    }

    @Test fun checkedTokensBindMintOwnerAndOptionalIdempotentCreation() = runTest {
        listOf(CreateBuilder.TOKEN_PROGRAM, CreateBuilder.TOKEN_2022_PROGRAM).forEach { program ->
            listOf(false, true).forEach { create ->
                val proposal = f.proposal(f.token(create, program))
                val transfer = f.parse(f.packet(proposal), f.accounts(proposal))
                assertEquals(proposal, transfer.proposal)
                assertContentEquals(proposal.compactMessage(), transfer.compactMessage)
            }
        }
    }

    @Test fun unknownOwnerExtensionUncheckedDecimalsAndNoncanonicalDestinationStopReview() = runTest {
        val proposal = f.proposal(f.token())
        val rows = f.accounts(proposal)
        val packet = f.packet(proposal)
        fun altered(i: Int, update: (AccountInfo) -> AccountInfo?): List<AccountInfo?> =
            rows.toMutableList().also { it[i] = update(requireNotNull(it[i])) }
        fun AccountInfo.withData(update: (ByteArray) -> ByteArray): AccountInfo =
            copy(dataB64 = Base64.getEncoder().encodeToString(update(Base64.getDecoder().decode(dataB64))))
        listOf(
            emptyList(), rows.reversed(), altered(0) { null }, altered(1) { null }, altered(2) { null },
            altered(0) { it.copy(executable = true) }, altered(2) { it.copy(owner = f.creator) },
            altered(1) { it.withData { b -> b + 1.toByte() } },
            altered(1) { it.withData { b -> b.also { a -> a[44] = 8 } } },
            altered(0) { it.withData { b -> b.also { a -> a[108] = 2 } } },
            altered(2) { it.withData { b -> b.also { a -> a.fill(7, 32, 64) } } },
            altered(2) { it.withData { b -> b.also { a -> a.fill(7, 0, 32) } } },
        ).forEachIndexed { i, wrong -> assertFails("Account mutation $i") { f.parse(packet, wrong) } }
        val ix = proposal.innerInstructions().single()
        val unchecked = TransactionInstruction(ix.programId, ix.accounts, ix.data.also { it[0] = 3 })
        assertFails { f.parse(f.packet(instructions = listOf(unchecked)), rows) }
        val create = f.proposal(f.token(create = true))
        val setup = create.innerInstructions().first()
        val nonIdempotent = TransactionInstruction(setup.programId, setup.accounts, byteArrayOf())
        assertFails { f.parse(f.packet(instructions = listOf(nonIdempotent, ix)), f.accounts(create)) }
    }
}
