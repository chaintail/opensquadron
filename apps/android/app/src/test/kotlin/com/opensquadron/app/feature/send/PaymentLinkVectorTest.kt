package com.opensquadron.app.feature.send

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.opensquadron.app.feature.assets.*
import com.opensquadron.app.feature.squadrons.decodeQr
import com.opensquadron.app.feature.squadrons.decodeRecipientQr
import com.opensquadron.app.feature.squadrons.parseLookup
import com.opensquadron.app.feature.squadrons.qrPixels
import com.opensquadron.app.feature.squadrons.readQr
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.security.MessageDigest
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import org.junit.Test

/** Frozen results from web's makePaymentRequest, captureText, paymentAmount and checkRequest.
 * The largest SOL example exercises wire precision, not spendability above the rent reserve. */
class PaymentLinkVectorTest {
    private val doc by lazy {
        val data = requireNotNull(javaClass.getResourceAsStream("/payments/requests.json")).use { it.readBytes() }
        val hash = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
        assertEquals("364d10612ce90a2767afd03998c53355412dd0cbc090cd2614f5ae5ce2b07496", hash)
        Json.parseToJsonElement(data.decodeToString()).jsonObject
    }
    private fun JsonObject.text(field: String) = getValue(field).jsonPrimitive.content
    private val multisig get() = Address(doc.text("multisig"))
    private val owner get() = Address(doc.text("recipient"))
    private val index get() = doc.getValue("index").jsonPrimitive.int
    private fun cases(name: String, count: Int) = doc.getValue(name).jsonArray.also { assertEquals(count, it.size) }
    private fun scan(pixels: IntArray, width: Int = QR_SIDE, height: Int = QR_SIDE) =
        decodeRecipientQr(width, height, pixels) { captureRecipient(it, qr = true) }

    @Test fun allEightVaultRequestsAndPixelsMatchTheExactWebURIs() {
        for (entry in cases("canonical", 8)) {
            val vector = entry.jsonObject
            val asset = PaymentAsset.valueOf(vector.text("symbol"))
            val request = assertNotNull(VaultRequest.make(multisig, index, asset, vector.text("input"), SOLANA_MAINNET))
            assertEquals(owner, request.vault)
            assertEquals(vector.text("uri"), request.uri)
            assertEquals(vector.text("amount"), request.amount.exact)
            assertEquals(vector.text("raw"), request.amount.raw)
            assertFalse(request.toString().contains(owner.value))
            val pixels = requestPixels(request)
            assertEquals(request.uri, decodeRecipientQr(QR_SIDE, QR_SIDE, pixels) { it })
            val read = assertIs<RecipientInput.Request>(scan(pixels))
            assertEquals(owner, read.recipient)
            assertEquals(asset, read.asset)
            assertEquals(request.amount.raw, read.amount?.raw)
            assertNull(read.label)
            assertNull(read.message)
            assertNull(readQr(QR_SIDE, QR_SIDE, pixels, ::parseRawRecipient))
            assertNull(decodeQr(QR_SIDE, QR_SIDE, pixels, ::parseLookup))
        }
    }

    @Test fun notesAndAbsentAmountsAreDistinctFromPlainAddresses() {
        for (entry in cases("requests", 5)) {
            val vector = entry.jsonObject
            val captured = assertIs<RecipientInput.Request>(captureRecipient(vector.text("uri")))
            assertEquals(owner, captured.recipient)
            assertEquals(vector.text("mint"), captured.asset.mint)
            assertEquals(vector["amount"]?.jsonPrimitive?.content, captured.amount?.exact)
            assertEquals(vector["label"]?.jsonPrimitive?.content, captured.label)
            assertEquals(vector["message"]?.jsonPrimitive?.content, captured.message)
            assertFalse(captured.toString().contains(owner.value))
        }
        for (entry in cases("addresses", 3)) {
            assertEquals(owner, assertIs<RecipientInput.Plain>(captureRecipient(entry.jsonPrimitive.content)).address)
        }
    }

    @Test fun everyRejectedWebVectorIsRefusedBeforeAnyBalanceRead() {
        for (entry in cases("refused", 51)) {
            val value = entry.jsonPrimitive.content
            val problem = assertIs<RecipientInput.Invalid>(captureRecipient(value)).problem
            assertFalse(problem.contains(owner.value))
            assertIs<RecipientInput.Invalid>(captureRecipient(value, qr = true))
        }
    }

    @Test fun networkIndexPrecisionAndTextLimitsApplyWithoutRounding() {
        for (asset in PaymentAsset.entries) {
            for (network in listOf("", "solana:devnet", "solana:testnet", "solana:mainnet?"))
                assertNull(VaultRequest.make(multisig, 0, asset, "1", network))
            for (bad in listOf(-1, 256)) assertNull(VaultRequest.make(multisig, bad, asset, "1", SOLANA_MAINNET))
            for (bad in listOf("", "0", "0.0", " 1", "1 ", "1\n", "١", "+2", "-1", "02", "3e4", "3,2",
                ".1", "1.", "1." + "0".repeat(asset.decimals + 1), "4".repeat(31), "18446744073709551616"))
                assertNull(PaymentAmount.parse(bad, asset))
            assertNotNull(VaultRequest.make(multisig, 255, asset, "1", SOLANA_MAINNET))
        }
        val start = "solana:" + owner.value + "?"
        for (bad in listOf("label=" + "X".repeat(81), "message=" + "A".repeat(241),
            "message=" + "%41".repeat(700), "label=%E2%80%A8", "message=%E2%81%A7",
            "label=%ED%A0%80", "amount=1\u0000", "amount=1\u00a0", "label=\uD800",
            "label=%80", "amount=1&message=hi\nthere", "message=hi\\there", "x=foo"))
            assertIs<RecipientInput.Invalid>(captureRecipient(start + bad))
        assertIs<RecipientInput.Request>(captureRecipient(start + "message=" + "A".repeat(240)))
    }

    @Test fun oldAddressAndInvitationReadersStayStrictAndTwoCodesCannotCompete() {
        val address = receivePixels(owner)
        assertEquals(owner, assertIs<RecipientInput.Plain>(scan(address)).address)
        assertEquals(owner, readQr(QR_SIDE, QR_SIDE, address, ::parseRawRecipient))
        val invitation = qrPixels(multisig)
        assertEquals(multisig, readQr(QR_SIDE, QR_SIDE, invitation))
        assertIs<RecipientInput.Invalid>(scan(invitation))
        assertIs<RecipientInput.Invalid>(captureRecipient(" " + owner.value, qr = true))
        val request = requestPixels(assertNotNull(VaultRequest.make(multisig, index, PaymentAsset.SOL, "1", SOLANA_MAINNET)))
        val both = IntArray(address.size * 2) {
            val x = it % (2 * QR_SIDE)
            (if (x < QR_SIDE) address else request)[it / (2 * QR_SIDE) * QR_SIDE + x % QR_SIDE]
        }
        assertNull(scan(both, QR_SIDE * 2))
        assertNull(scan(request, 1_601, QR_SIDE))
        assertNull(scan(request, QR_SIDE, 0))
        assertNull(scan(IntArray(100)))
        assertNull(scan(IntArray(QR_SIDE * QR_SIDE)))
        val inverted = IntArray(request.size) { request[it] xor 0x00ffffff }
        assertEquals(owner, assertIs<RecipientInput.Request>(scan(inverted)).recipient)
    }

    @Test fun aLongSingleCodeAndRejectedTransactionRequestsUseTheRecipientReaderOnly() {
        val prefix = "solana:" + owner.value + "?"
        fun pixels(text: String): IntArray {
            val bits = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, QR_SIDE, QR_SIDE)
            return IntArray(QR_SIDE * QR_SIDE) { if (bits[it % QR_SIDE, it / QR_SIDE]) -16777216 else -1 }
        }
        val note = "x".repeat(220)
        val code = pixels(prefix + "amount=1&message=" + note)
        assertEquals(note, assertIs<RecipientInput.Request>(scan(code)).message)
        assertNull(decodeQr(QR_SIDE, QR_SIDE, code) { it })
        for (unsupported in listOf("solana:https://example.invalid/tx", prefix + "amount=1&amount=1", prefix + "memo=hi"))
            assertIs<RecipientInput.Invalid>(scan(pixels(unsupported)))
    }
}
