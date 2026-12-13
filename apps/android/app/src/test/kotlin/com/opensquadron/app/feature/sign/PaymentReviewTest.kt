package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.activity.*
import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.send.USDC
import com.opensquadron.app.feature.send.otherPayee
import java.io.StringWriter
import java.nio.file.Path
import java.util.Base64
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.create.*
import org.junit.Test

/** Stripped unsigned SDK cases from WEB-08. Only native test code can load this file. */
internal class WebPayments(name: String) {
    private val file = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")),
        "apps/android/app/src/test/resources/payments/unsigned.json")
    private val raw = Json.parseToJsonElement(file.toFile().readText()).jsonObject
    val sample = raw.getValue("examples").jsonObject.getValue(name).jsonObject
    private fun JsonObject.text(field: String) = getValue(field).jsonPrimitive.content
    private val token = sample.getValue("asset").jsonObject
    private val mint = token.text("mint")
    private val decimals = token.text("decimals").toInt()
    val lines = sample.getValue("lines").jsonArray.map { it.jsonObject }
    val compact = Base64.getDecoder().decode(sample.text("innerB64"))
    val hash = sample.text("hash")
    val instructions = StoredMessages.decompile(compact, encoding = StoredMessages.Encoding.COMPACT)
    val actions = LiveSignChainGateway.defaultSigningDecoderRegistry().decodeAll(instructions).actions
    private val payments = lines.map {
        val rawAmount = it.text("amount").toBigDecimal().movePointRight(decimals).toBigIntegerExact().toString()
        TransferLine(it.text("recipient"), rawAmount, it.text("createsAccount").toBooleanStrict())
    }
    val proposal = TransferProposal(
        sample.text("multisig"), sample.text("index"), sample.text("vaultIndex").toInt(), sample.text("creator"),
        payments.first().recipient,
        if (mint == "SOL") TransferAsset.Sol else TransferAsset.Token(mint, decimals, Programs.TOKEN,
            payments.first().createRecipientAccount),
        payments.first().amountRaw, sample.text("memo"), AdditionalPayments(payments.drop(1)),
    )

    init {
        require(raw.text("sdkFixtureSha256") == "e3f327ef30ac2ae276d31b8f04cf24be9674bf4b34616e701c19174b89af20cf")
        require(TransferProposal.sha256Hex(compact) == hash)
    }
}

class PaymentReviewTest {
    private val sol = WebPayments("sol")
    private val spl = WebPayments("spl")

    @Test fun browserVaultBytesMatchNativeCompilationAndEveryOrderedDestination() {
        for ((web, exact) in listOf(sol to "2.001000001", spl to "100.000001", WebPayments("spl-new") to "10")) {
            assertContentEquals(web.compact, web.proposal.compactMessage())
            assertEquals(web.hash, web.proposal.intent().payloadHash)
            val payments = assertNotNull(paymentReview(web.actions))
            assertEquals(exact, payments.totalExact)
            assertEquals(web.lines.size, payments.lines.size)
            assertEquals(web.lines.map { it.getValue("destination").jsonPrimitive.content }, payments.lines.map { it.to.value })
            assertEquals(web.lines.map { it.getValue("source").jsonPrimitive.content }, payments.lines.map { it.from.value })
            assertEquals(web.lines.map { it.getValue("amount").jsonPrimitive.content }, payments.lines.map { it.amount.value })
            assertFalse(payments.needsCare)
        }
        assertEquals("Send to 2 addresses", SignRules.summaryOf(sol.actions))
        assertEquals("2.001000001\u00A0SOL", SignRules.amountOf(sol.actions))
        assertEquals("Send to 2 accounts", SignRules.summaryOf(spl.actions))
        assertEquals("100.000001\u00A0USDC", SignRules.amountOf(spl.actions))
        assertTrue(paymentReview(spl.actions)!!.notes.any { "rent" in it })
    }

    @Test fun repeatedDestinationCountsEachPaymentAndRequiresAttention() {
        val pair = sol.actions.filterIsInstance<DecodedActionTransfer>()
        val repeated = listOf(pair.first(), pair.last().copy(to = pair.first().to))
        val payments = assertNotNull(paymentReview(repeated))
        assertTrue(payments.repeated && payments.needsCare)
        assertEquals("2 transfers to 1 account", payments.heading)
        assertEquals("2.001000001", payments.totalExact)
        val changes = listOf(
            SimulationCheckDiffsItem(pair.first().from, pair.first().asset, U64("2001000002"), U64("1")),
            SimulationCheckDiffsItem(pair.first().to, pair.first().asset, U64("0"), U64("2001000001")),
        )
        assertTrue(transfersAgree(repeated, changes))
        assertFalse(transfersAgree(pair, changes))
        assertFalse(transfersAgree(repeated, changes + changes.first()))
        assertFalse(transfersAgree(repeated, changes.dropLast(1) + changes.last().copy(after = U64("2001000000"))))
        assertFalse(transfersAgree(repeated, changes.dropLast(1) + changes.last().copy(asset = pair.first().asset.copy(decimals = 8))))
    }

    @Test fun unmatchedOrMixedPaymentsHaveNoMainAmountOrAssumedIdentity() {
        val lines = sol.actions.filterIsInstance<DecodedActionTransfer>()
        val original = lines[1]
        val other = DecodedActionTokenAuthority(op = DecodedActionTokenAuthorityOp.V_closeAccount,
            account = lines[0].from, to = lines[0].to)
        for (second in listOf(original.copy(asset = original.asset.copy(decimals = 8)),
            original.copy(from = Address(otherPayee(3))), original.copy(to = original.from),
            original.copy(amount = Exact("0.0000000001")), spl.actions.last(), other)) {
            val actions = listOf(lines.first(), second)
            assertNull(SignRules.amountOf(actions))
            assertNull(SignRules.amountOf(actions.reversed()))
            assertFalse(SignRules.summaryOf(actions).contains("0.000000001"))
            assertTrue(assertNotNull(paymentReview(actions)).needsCare)
        }
        assertEquals("1 transfer and 1 other action", SignRules.summaryOf(listOf(other, original)))
        val unknown = AssetRef(AssetMint(otherPayee(4)), "USDC", 9)
        val disguised = lines.map { it.copy(asset = unknown) }
        val text = assertNotNull(SignRules.amountOf(disguised))
        assertFalse("USDC" in text)
        assertFalse("USDC" in SignRules.summaryOf(listOf(disguised.first())))
        assertTrue(assertNotNull(paymentReview(disguised)).notes.any { "mint" in it })
        assertEquals("2.001000001\u00A0SOL", SignRules.amountOf(lines.map { it.copy(asset = it.asset.copy(symbol = "USDC")) }))
        assertEquals("100.000001\u00A0USDC", SignRules.amountOf(
            spl.actions.filterIsInstance<DecodedActionTransfer>().map { it.copy(asset = it.asset.copy(symbol = "SOL")) }))
    }

    @Test fun historyRetainsEveryLineAndNeverNamesOneCounterpartyForSeveral() {
        val h = ActivityHarness()
        val pair = h.view().copy(actions = spl.actions).executionLine()
        assertEquals("Send to 2 accounts", pair.title)
        assertEquals("100.000001 USDC", pair.token)
        assertNull(pair.recipient)
        val found = ActivityFilters(search = spl.proposal.destinations.last()).apply(listOf(pair), emptyList(), emptyMap())
        assertEquals(1, found.size)
        val json = StringWriter().also { LedgerExport(h.scope, found, LedgerFormat.JSON, "checked").write(it) }
        val record = Json.parseToJsonElement(json.toString()).jsonObject.getValue("rows").jsonArray.single().jsonObject
        assertEquals(JsonNull, record["counterparty"])
        assertEquals(JsonPrimitive("100000001"), record["raw_amount"])
        val exported = record.getValue("payment_lines").jsonArray.map { it.jsonObject }
        assertEquals(spl.proposal.destinations, exported.map { it.getValue("destination").jsonPrimitive.content })
        assertTrue(exported.all { it["mint"] == JsonPrimitive(USDC) })
        val mixed = h.view().copy(actions = sol.actions + spl.actions).executionLine()
        assertNull(mixed.amount)
        assertNull(mixed.source)
        assertNull(mixed.recipient)
    }
}
