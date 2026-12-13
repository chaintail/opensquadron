package com.opensquadron.app.feature.send

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.opensquadron.app.feature.squadrons.member
import com.opensquadron.app.feature.squadrons.qrPixels
import com.opensquadron.app.feature.squadrons.readQr
import com.opensquadron.app.wallet.SignOutcome
import java.io.File
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.Test

class TransferVectorTest {
    private fun vector(file: String, name: String): JsonObject {
        val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
        val doc = Json.parseToJsonElement(File(root, "packages/vectors/out/squads/$file.json").readText())
        return doc.jsonObject.getValue("cases").jsonArray.map { it.jsonObject }
            .single { it["name"]?.jsonPrimitive?.content == name }
    }

    private fun JsonObject.text(name: String) = getValue(name).jsonPrimitive.content

    private fun String.unhex() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test fun decodedRecipientQrAcceptsOnlyAPlainAddress() {
        fun pixels(value: String): IntArray {
            val matrix = QRCodeWriter().encode(value, BarcodeFormat.QR_CODE, 512, 512)
            return IntArray(512 * 512) { if (matrix[it % 512, it / 512]) 0xff000000.toInt() else 0xffffffff.toInt() }
        }
        assertEquals(member, readQr(512, 512, pixels(member.value), ::parseRawRecipient))
        assertNull(readQr(512, 512, pixels("solana:${member.value}?amount=1"), ::parseRawRecipient))
        assertNull(readQr(512, 512, qrPixels(member), ::parseRawRecipient))
    }

    @Test fun fakeWalletReceivesThePinnedTransferAndPhoneProposal() = runBlocking<Unit> {
        val message = vector("message", "transfer_no_lookup")
        val input = message.getValue("input").jsonObject
        val expected = message.getValue("expected").jsonObject.text("compactHex").unhex()
        val ix = input.getValue("instructions").jsonArray.single().jsonObject
        val transfer = TransactionInstruction(ix.text("programId"), ix.getValue("accounts").jsonArray.map {
            val key = it.jsonObject
            AccountMeta(key.text("pubkey"), key.getValue("isSigner").jsonPrimitive.boolean,
                key.getValue("isWritable").jsonPrimitive.boolean)
        }, ix.text("dataHex").unhex())
        val accounts = vector("ix", "vault_transaction_create_transfer_no_lookup")
            .getValue("input").jsonObject.getValue("accounts").jsonObject
        val wire = CreateBuilder.transferProposal(accounts.text("multisig"), "9007199254740993",
            accounts.text("creator"), input.text("blockhash"), transfer)
        val f = TransferFixture(amount = "9007199254740993", vectorActor = member)
        var calls = 0
        val wallet = TransferWallet { envelope, active, recheck ->
            assertTrue(active() && recheck())
            calls++
            assertEquals(input.text("vault"), envelope.proposal.vault)
            assertContentEquals(expected, envelope.proposal.compactMessage())
            assertContentEquals(wire.wire, Base64.getDecoder().decode(envelope.prepared().txB64))
            SignOutcome.Declined
        }
        val workflow = TransferWorkflow(f, wallet, f, f, { it == f.scope }, { f.now })
        val draft = formDraft(f.scope, f.holding, "9007199.254740993", transfer.accounts[1].pubkey, "")
        val review = workflow.preview(draft, f.hash.slot)
        assertIs<TransferResult.Stopped>(workflow.submit(review))
        assertEquals(1, calls)
        assertEquals(0, f.sent)
    }
}
