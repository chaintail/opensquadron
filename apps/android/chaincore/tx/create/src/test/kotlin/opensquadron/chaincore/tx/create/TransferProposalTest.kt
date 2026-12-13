package opensquadron.chaincore.tx.create

import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.assertInstruction
import opensquadron.chaincore.tx.wire.obj
import opensquadron.chaincore.tx.wire.text
import opensquadron.chaincore.tx.wire.unhex
import opensquadron.chaincore.tx.wire.vectorCases
import org.junit.jupiter.api.Test

class TransferProposalTest {
    private val vector = vectorCases("message").single { it.text("name") == "transfer_no_lookup" }
    private val input = vector.obj("input")
    private val accounts = vectorCases("ix").single { it.text("name") == "vault_transaction_create_transfer_no_lookup" }
        .obj("input").obj("accounts")
    private val blockhash = input.text("blockhash")
    private val transfer = TransferProposal(
        multisig = accounts.text("multisig"), index = "9007199254740993", creator = accounts.text("creator"),
        recipient = input.getValue("instructions").jsonArray.single().jsonObject.getValue("accounts")
            .jsonArray[1].jsonObject.text("pubkey"),
        vaultIndex = 0, asset = TransferAsset.Sol, amountRaw = "9007199254740993",
    )
    private val token = TransferAsset.Token(
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 6, CreateBuilder.TOKEN_PROGRAM, true,
    )

    @Test
    fun reviewedSolMatchesThePinnedSquadsMessageAndNeverApproves() {
        assertEquals(input.text("vault"), transfer.vault)
        assertInstruction(input.getValue("instructions").jsonArray.single().jsonObject, transfer.innerInstructions().single())
        val compact = vector.obj("expected").text("compactHex").unhex()
        assertContentEquals(compact, transfer.compactMessage())
        assertEquals(TransferProposal.sha256Hex(compact), transfer.intent().payloadHash)
        assertEquals(SignAction.V_vault_create, transfer.intent().action)
        val expected = CreateBuilder.transferProposal(transfer.multisig, transfer.index, transfer.creator, blockhash,
            CreateBuilder.solTransfer(transfer.vault, transfer.recipient, transfer.amountRaw))
        assertContentEquals(expected.wire, transfer.transaction(blockhash).wire)
        assertEquals(listOf(transfer.creator), transfer.transaction(blockhash).requiredSigners)
    }

    @Test
    fun checkedTransferDerivesBothProgramsAssociatedAccountsAndIdempotentBytesFromVectors() {
        val cases = VectorLoader().cases("decode-core/ata.json").map { it.jsonObject }
            .filter { it.text("name").endsWith("idempotent_mint") }
        assertEquals(2, cases.size)
        for (case in cases) {
            val input = case.obj("input")
            val args = input.obj("params")
            val asset = token.copy(mint = args.text("mint"), program = args.text("tokenProgramId"))
            assertEquals(args.text("associatedToken"), asset.associatedAddress(args.text("owner")))
            val create = asset.createAssociated(args.text("payer"), args.text("owner"))
            val oracle = input.obj("instruction")
            assertEquals(oracle.text("programId"), create.programId)
            assertEquals(oracle.getValue("keys").jsonArray.map { key -> key.jsonObject.let {
                AccountMeta(it.text("pubkey"), it.getValue("isSigner").jsonPrimitive.boolean,
                    it.getValue("isWritable").jsonPrimitive.boolean)
            } }, create.accounts)
            assertContentEquals(Base64.getDecoder().decode(oracle.text("dataB64")), create.data)
        }
    }

    @Test
    fun destinationCreationAndTransferStayTogetherInsideTheProposal() {
        val proposal = transfer.copy(asset = token, vaultIndex = 255, amountRaw = "18446744073709551615")
        val inner = proposal.innerInstructions()
        assertEquals(2, inner.size)
        assertEquals(proposal.vault, inner[0].accounts[0].pubkey)
        assertEquals(proposal.destination, inner[0].accounts[1].pubkey)
        assertEquals(proposal.recipient, inner[0].accounts[2].pubkey)
        assertContentEquals(byteArrayOf(1), inner[0].data)
        assertEquals(listOf(proposal.source, token.mint, proposal.destination, proposal.vault), inner[1].accounts.map { it.pubkey })
        assertContentEquals(byteArrayOf(12) + ByteArray(8) { (-1).toByte() } + byteArrayOf(6), inner[1].data)
        val expected = SolanaWire.v0(proposal.creator, blockhash, listOf(
            CreateBuilder.vaultTransactionCreate(proposal.multisig, proposal.index, proposal.creator, inner, proposal.vaultIndex),
            CreateBuilder.proposalCreate(proposal.multisig, proposal.index, proposal.creator),
        ))
        assertContentEquals(expected.wire, proposal.transaction(blockhash).wire)
        val existing = proposal.copy(asset = token.copy(createRecipientAccount = false))
        assertEquals(1, existing.innerInstructions().size)
        assertNotEquals(existing.intent(), proposal.intent())
        assertNotEquals(proposal.source, transfer.copy(asset = token).source)
    }

    @Test
    fun rejectsAnAlteredOuterDeclarationWalletPayloadOrReview() {
        val envelope = TransferEnvelope(transfer, blockhash, 100)
        val tx = envelope.prepared()
        val key = transfer.creator
        val intent = transfer.intent()
        val wire = envelope.checkedWire(tx, key, intent)!!
        assertContentEquals(transfer.transaction(blockhash).wire, wire)
        wire[wire.lastIndex] = (wire.last().toInt() xor 1).toByte()
        for (bad in listOf(
            tx.copy(txB64 = Base64.getEncoder().encodeToString(wire)),
            tx.copy(lastValidBlockHeight = 101),
            tx.copy(requiredSigners = listOf(Address(transfer.recipient))),
            tx.copy(squadsInstructions = tx.squadsInstructions + "proposal_approve"),
            tx.copy(transactionIndex = U64("1")),
            tx.copy(computeUnitLimit = 1),
        )) assertNull(envelope.checkedWire(bad, key, intent))
        assertNull(envelope.checkedWire(tx, transfer.recipient, intent))
        assertNull(envelope.checkedWire(tx, key, intent.copy(action = SignAction.V_vault_createAndApprove)))
        assertNull(envelope.checkedWire(tx, key, transfer.copy(amountRaw = "1").intent()))
        assertNull(envelope.copy(proposal = transfer.copy(memo = "changed")).checkedWire(tx, key, intent))
        assertNull(envelope.copy(blockhash = transfer.recipient).checkedWire(tx, key, intent))
        assertTrue(tx.squadsInstructions == listOf("vault_transaction_create", "proposal_create"))
    }

    private fun nextLine(n: Int, amountRaw: String = "1", setup: Boolean = false) = TransferLine(
        SquadsPda.vault(transfer.multisig, n).pubkey, amountRaw, setup,
    )

    @Test
    fun multiplePaymentsAreFrozenAndAnyChangedLineInvalidatesTheWholeReview() {
        val editable = mutableListOf(nextLine(1, "2001000000"))
        val proposal = transfer.copy(amountRaw = "1", additional = AdditionalPayments(editable))
        editable.clear()
        assertEquals("2001000001", proposal.totalRaw)
        assertEquals(listOf(proposal.recipient, nextLine(1).recipient), proposal.destinations)
        assertEquals(2, proposal.innerInstructions().size)
        val envelope = TransferEnvelope(proposal, blockhash, 100)
        val prepared = envelope.prepared()
        assertEquals(listOf("vault_transaction_create", "proposal_create"), prepared.squadsInstructions)
        assertContentEquals(proposal.transaction(blockhash).wire,
            envelope.checkedWire(prepared, proposal.creator, proposal.intent()))
        for (changed in listOf(nextLine(1, "2001000001"), nextLine(2, "2001000000"))) {
            val altered = proposal.copy(additional = AdditionalPayments(listOf(changed)))
            assertNotEquals(proposal.intent(), altered.intent())
            assertNull(envelope.checkedWire(TransferEnvelope(altered, blockhash, 100).prepared(),
                proposal.creator, proposal.intent()))
        }
    }

    @Test
    fun measureMaximumMemoAndFourNewRecipientAccountsInsideOnePacket() {
        for (asset in listOf(TransferAsset.Sol, token, token.copy(program = CreateBuilder.TOKEN_2022_PROGRAM))) {
            val setup = asset is TransferAsset.Token
            val extra = AdditionalPayments((1..3).map { nextLine(it, setup = setup) })
            val proposal = transfer.copy(amountRaw = "100000000", asset = asset, additional = extra,
                memo = "m".repeat(TransferProposal.MAX_MEMO_BYTES))
            val calls = proposal.innerInstructions()
            assertEquals(if (setup) 8 else 4, calls.size)
            assertEquals(4, proposal.destinations.distinct().size)
            val outer = proposal.transaction(blockhash)
            val inner = SolanaWire.v0(proposal.creator, blockhash, calls)
            assertEquals(listOf(proposal.creator), outer.requiredSigners)
            assertTrue(outer.wire.size <= 1232 && inner.wire.size <= 1232)
            assertEquals("100000003", proposal.totalRaw)
            println("PAYMENT_PACKET ${outer.wire.size} ${inner.wire.size}")
            if (asset is TransferAsset.Token) {
                proposal.payments.forEachIndexed { i, line ->
                    assertEquals(asset.associatedAddress(line.recipient), calls[2 * i + 1].accounts[2].pubkey)
                    assertEquals(line.recipient, calls[2 * i].accounts[2].pubkey)
                }
            }
        }
    }

    @Test
    fun rejectExtraDuplicateOwnVaultOverflowsAndAliasedTokenAccounts() {
        assertFailsWith<IllegalArgumentException> { AdditionalPayments(emptyList()) }
        assertFailsWith<IllegalArgumentException> { AdditionalPayments((1..4).map { nextLine(it) }) }
        assertFailsWith<IllegalArgumentException> { TransferLine(transfer.recipient, "0") }
        assertFailsWith<IllegalArgumentException> { TransferLine(transfer.recipient, "01") }
        fun extra(vararg items: TransferLine) = AdditionalPayments(items.toList())
        val usdc = transfer.copy(asset = token)
        for (key in listOf(transfer.recipient, transfer.vault, transfer.transactionAddress, usdc.destination,
            usdc.source, token.mint)) {
            assertFailsWith<IllegalArgumentException> { usdc.copy(additional = extra(TransferLine(key, "1"))) }
        }
        assertFailsWith<IllegalArgumentException> { transfer.copy(additional = extra(nextLine(1), nextLine(1))) }
        assertFailsWith<IllegalArgumentException> { transfer.copy(additional = extra(nextLine(1, setup = true))) }
        assertFailsWith<IllegalArgumentException> {
            transfer.copy(amountRaw = "18446744073709551615", additional = extra(nextLine(1)))
        }
    }

    @Test
    fun exactSiteRepeatKeepsBothInstructionsAndNeverRelaxesComposedPayments() {
        val repeated = TransferLine(transfer.recipient, transfer.amountRaw)
        val lines = mutableListOf(nextLine(1), nextLine(2), repeated)
        val requestId = "11".repeat(32)
        val imported = AdditionalPayments.importedRepeats(lines, requestId)
        val pair = transfer.copy(additional = imported)
        lines.clear()
        assertEquals(4, pair.payments.size)
        assertEquals(requestId, pair.additional!!.repeatedRequest)
        val instructions = pair.innerInstructions()
        assertEquals(4, instructions.size)
        assertEquals(instructions.first().accounts, instructions.last().accounts)
        assertContentEquals(instructions.first().data, instructions.last().data)
        assertFailsWith<IllegalArgumentException> { pair.copy(additional = AdditionalPayments(imported.lines)) }
        assertFailsWith<IllegalArgumentException> { pair.copy(memo = "changed") }
        assertFailsWith<IllegalArgumentException> { AdditionalPayments.importedRepeats(imported.lines, "bad") }
        assertFailsWith<IllegalArgumentException> {
            pair.copy(additional = AdditionalPayments.importedRepeats(listOf(nextLine(1)), requestId))
        }
    }

    @Test
    fun oneImportedTokenAccountCanReceiveTwiceButCanOnlyBeCreatedOnce() {
        val repeated = TransferLine(transfer.recipient, "7")
        fun extra(line: TransferLine) = AdditionalPayments.importedRepeats(listOf(line), "aa".repeat(32))
        val pair = transfer.copy(asset = token, additional = extra(repeated))
        assertEquals(3, pair.innerInstructions().size)
        assertEquals(pair.destinations.first(), pair.destinations.last())
        assertFailsWith<IllegalArgumentException> { pair.copy(additional = extra(repeated.copy(createRecipientAccount = true))) }
        assertFailsWith<IllegalArgumentException> {
            pair.copy(additional = AdditionalPayments.importedRepeats(listOf(repeated, TransferLine(pair.source, "2")),
                "ab".repeat(32)))
        }
    }

    @Test
    fun mixedAmountsNeverShareUnitsAndEveryPositionIsBoundToOneWalletMessage() {
        val unit = token.unit()
        val editing = mutableListOf(
            nextLine(1, "1000001", true).copy(alternateAsset = unit),
            nextLine(2, "2999999", true).copy(alternateAsset = unit),
            nextLine(1, "1").copy(alternateAsset = unit),
        )
        val hash = "89".repeat(32)
        val proposal = transfer.copy(additional = AdditionalPayments.importedMixed(editing, hash, true))
        val envelope = TransferEnvelope(proposal, blockhash, 777)
        val prepared = envelope.prepared()
        assertEquals(transfer.amountRaw, proposal.totals.getValue(TransferAsset.Sol).toString())
        assertEquals("4000001", proposal.totals.getValue(unit).toString())
        assertFailsWith<IllegalArgumentException> { proposal.totalRaw }
        assertEquals(listOf(TransferAsset.Sol, unit, unit, unit), proposal.assets)
        assertEquals(6, proposal.innerInstructions().size)
        assertEquals(proposal.destinations[1], proposal.destinations[3])
        assertEquals(listOf("vault_transaction_create", "proposal_create"), prepared.squadsInstructions)
        assertContentEquals(proposal.transaction(blockhash).wire, envelope.checkedWire(prepared, proposal.creator, proposal.intent()))
        editing[2] = editing.last().copy(amountRaw = "2")
        val altered = proposal.copy(additional = AdditionalPayments.importedMixed(editing, hash, true))
        assertNotEquals(proposal.intent(), altered.intent())
        assertNull(envelope.checkedWire(prepared, proposal.creator, altered.intent()))
        assertNull(envelope.checkedWire(envelope.copy(proposal = altered).prepared(), proposal.creator, proposal.intent()))
    }

    @Test
    fun tokenFirstAllowsIndependentSolAndToken2022SourcesWithoutImplicitAccountSetup() {
        val other = TransferAsset.Token(nextLine(7).recipient, 2, CreateBuilder.TOKEN_2022_PROGRAM, false)
        val max = "18446744073709551615"
        val items = listOf(nextLine(1, max).copy(alternateAsset = TransferAsset.Sol),
            nextLine(2, max).copy(alternateAsset = other), nextLine(3, "3"))
        val p = transfer.copy(asset = token, amountRaw = "7",
            additional = AdditionalPayments.importedMixed(items, "fe".repeat(32), false))
        assertEquals(listOf("10", max, max), p.totals.values.map { it.toString() })
        assertEquals(listOf(token.associatedAddress(p.vault), p.vault, other.associatedAddress(p.vault)), p.sources.values.toList())
        assertEquals(listOf(token.program, SquadsPda.SYSTEM_PROGRAM, other.program, token.program),
            p.innerInstructions().drop(1).map { it.programId })
        assertEquals(1, p.payments.count { it.createRecipientAccount })
    }

    @Test
    fun mixedJournalCannotAliasAccountsBypassRepeatReviewOrOverflowOneMint() {
        val line = nextLine(1, "1", true).copy(alternateAsset = token.unit())
        val hash = "da".repeat(32)
        fun make(vararg extra: TransferLine) = transfer.copy(
            additional = AdditionalPayments.importedMixed(listOf(line) + extra, hash, false))
        assertFailsWith<IllegalArgumentException> { AdditionalPayments(listOf(line)) }
        assertFailsWith<IllegalArgumentException> { AdditionalPayments.importedRepeats(listOf(line), hash) }
        assertFailsWith<IllegalArgumentException> { make().copy(memo = "extra") }
        assertFailsWith<IllegalArgumentException> { make(line.copy(createRecipientAccount = false)) }
        assertFailsWith<IllegalArgumentException> { make(nextLine(2, "18446744073709551615").copy(alternateAsset = token.unit())) }
        assertFailsWith<IllegalArgumentException> { make(nextLine(2).copy(alternateAsset = token.copy(decimals = 3, createRecipientAccount = false))) }
        assertFailsWith<IllegalArgumentException> { make(nextLine(2).copy(alternateAsset = token.copy(program = CreateBuilder.TOKEN_2022_PROGRAM, createRecipientAccount = false))) }
        for (key in listOf(token.mint, token.associatedAddress(line.recipient), token.associatedAddress(transfer.vault))) {
            assertFailsWith<IllegalArgumentException> { make().copy(recipient = key) }
        }
    }

    @Test
    fun invalidAmountsReservedKeysAndInvisibleMemosStopBeforeCompilation() {
        for (raw in listOf("0", "-1", "01", "1.0", "1e3", "18446744073709551616")) {
            assertFailsWith<IllegalArgumentException> { transfer.copy(amountRaw = raw) }
            assertFailsWith<IllegalArgumentException> { transfer.copy(index = raw) }
        }
        for (key in listOf(transfer.multisig, transfer.vault, SquadsPda.SYSTEM_PROGRAM, transfer.transactionAddress,
            transfer.proposalAddress, token.mint, CreateBuilder.TOKEN_PROGRAM, "11")) {
            assertFailsWith<IllegalArgumentException> { transfer.copy(asset = token, recipient = key) }
        }
        for (memo in listOf("x\u202ey", "x\ny", " ", "x ", "€".repeat(41))) {
            assertFailsWith<IllegalArgumentException> { transfer.copy(memo = memo) }
        }
        assertFailsWith<IllegalArgumentException> { token.copy(program = transfer.creator) }
        assertFailsWith<IllegalArgumentException> { transfer.copy(vaultIndex = 256) }
        assertFailsWith<IllegalArgumentException> { TransferEnvelope(transfer, blockhash, 0) }
    }
}
