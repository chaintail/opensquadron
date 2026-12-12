package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.parseAmount
import java.math.BigInteger
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.ReadingExact
import opensquadron.chaincore.model.Source
import org.junit.Test

class SwapRouteTest {
    private fun JsonObject.put(key: String, element: JsonElement) = JsonObject(this + (key to element))
    private fun JsonObject.put(key: String, value: String) = put(key, JsonPrimitive(value))
    private fun SwapBank.deny(json: JsonObject) {
        assertFailsWith<SendStop> { parseQuote(order, json.toString(), base.now) }
    }

    @Test fun anonymousBuildBindsTheVaultWithoutAnyWalletOrProviderCredentials() {
        val f = SwapBank()
        val uri = buildUri(f.order)
        assertEquals("https", uri.scheme)
        assertEquals("api.jup.ag", uri.host)
        assertEquals("/swap/v2/build", uri.path)
        assertTrue(uri.query.contains("taker=${f.scope.vault}"))
        assertTrue(uri.query.contains("wrapAndUnwrapSol=true"))
        assertFalse(uri.toString().contains(f.p.creator))
        assertFalse(uri.toString().contains(f.p.multisig))
        assertFalse(uri.toString().contains("api-key"))
        val single = buildUri(f.order.copy(venue = SwapVenue.ONE))
        assertTrue(single.query.contains("dexes=1DEX&") && single.query.contains("onlyDirectRoutes=true"))
    }

    @Test fun directAndSharedV2VectorsDecodeAgainstThePinnedInputAndFloor() {
        for (name in listOf("direct-1dex", "direct-byreal", "routed", "all", "direct-1dex-reverse", "routed-reverse")) {
            val f = SwapBank(name)
            val q = f.quote
            assertEquals(if (name == "all") 2 else 1, q.legs.size)
            assertEquals(JupiterSwap.minimumOutRaw(BigInteger(q.outRaw), 50).toString(), q.minimum)
            assertTrue(q.instructions().all { ix -> ix.accounts.none { it.isSigner && it.pubkey != f.scope.vault } })
            assertTrue(f.plan.compactMessage().isNotEmpty())
            assertTrue(f.plan.transaction(f.base.hash.hash).wire.size <= 1232)
            assertEquals(listOf(f.p.creator, f.scope.vault), f.plan.simulation(f.base.hash.hash).requiredSigners)
        }
    }

    @Test fun splitPathsAndVenueSubstitutionsStop() {
        val f = SwapBank("direct-1dex-reverse")
        assertFailsWith<SendStop> { parseQuote(f.order, sample("reverse-all", f.order), 0) }
        assertFailsWith<SendStop> { parseQuote(f.order.copy(venue = SwapVenue.BYREAL), f.fixture, 0) }
    }

    @Test fun amountsKeepEveryAtomAndLeaveRentRoom() {
        val f = SwapBank()
        assertEquals("9007199254740993", parseAmount("9007199254.740993", f.order.sell))
        assertEquals("19.99503056", quickAmount(f.native, f.order.sell.copy(raw = "0"), 100))
        assertEquals("9007199254.740993", quickAmount(f.order.sell, f.native, 100))
        for (bad in listOf("0", "-1", "+1", "１", "1E2", "0.0000001", "1.", ".1", "001", "1 2", "1,2")) {
            assertFailsWith<SendStop> { parseAmount(bad, f.order.sell) }
        }
        assertFails { f.order.copy(amount = "18446744073709551616") }
        assertFails { f.order.copy(sell = f.order.sell.copy(decimals = 5)) }
        assertFails { f.order.copy(buy = f.order.sell.copy(vault = 1)) }
        assertFails { f.order.copy(sell = f.order.sell.copy(token2022 = true)) }
        assertFails { f.order.copy(buy = f.native.copy(mint = WRAPPED_SOL), sell = f.native) }
    }

    @Test fun malformedQuoteTermsNeverBecomeInstructions() {
        val f = SwapBank()
        val j = Json.parseToJsonElement(f.fixture).jsonObject
        for ((field, value) in listOf("inputMint" to WRAPPED_SOL, "outputMint" to USDC, "swapMode" to "ExactOut",
            "outAmount" to "34737529", "inAmount" to "2000001", "outAmount" to "0", "priceImpactPct" to "NaN",
            "otherAmountThreshold" to "1", "inAmount" to "01", "outAmount" to "18446744073709551616",
            "platformFee" to "1", "slippageBps" to "50", "transaction" to "opaque")) {
            f.deny(j.put(field, value))
        }
        f.deny(j.put("inAmount", JsonPrimitive(2_000_000)))
        f.deny(j.put("tipInstruction", j.getValue("swapInstruction")))
        f.deny(j.put("otherInstructions", j.getValue("setupInstructions")))
        f.deny(j.put("setupInstructions", JsonArray(emptyList())))
        f.deny(j.put("cleanupInstruction", j.getValue("swapInstruction")))
    }

    @Test fun everyRouteByteIsBoundIncludingTheFeeFieldsAndLegIndexes() {
        for (name in listOf("direct-1dex", "all")) {
            val f = SwapBank(name)
            val j = Json.parseToJsonElement(f.fixture).jsonObject
            val ix = j.getValue("swapInstruction").jsonObject
            val bytes = Base64.getDecoder().decode(f.quote.swap.dataB64)
            for (i in bytes.indices) {
                val bad = bytes.copyOf()
                bad[i] = (bad[i].toInt() xor 1).toByte()
                f.deny(j.put("swapInstruction", ix.put("data", Base64.getEncoder().encodeToString(bad))))
            }
        }
    }

    @Test fun byrealRequiresBothReadonlyTokenProgramsEvenWhenThePairIsClassic() {
        for ((name, start) in listOf("direct-byreal" to 10, "all" to 12)) {
            val f = SwapBank(name)
            val j = Json.parseToJsonElement(f.fixture).jsonObject
            val ix = j.getValue("swapInstruction").jsonObject
            val keys = ix.getValue("accounts").jsonArray
            for ((offset, replacement) in listOf(9 to Programs.TOKEN_2022, 10 to Programs.TOKEN)) {
                val accounts = JsonArray(keys.mapIndexed { index, entry ->
                    if (index == start + offset) entry.jsonObject.put("pubkey", replacement) else entry
                })
                f.deny(j.put("swapInstruction", ix.put("accounts", accounts)))
            }
        }
    }

    @Test fun everySwapSignerAndProgramIsChecked() {
        val f = SwapBank()
        val j = Json.parseToJsonElement(f.fixture).jsonObject
        val ix = j.getValue("swapInstruction").jsonObject
        val keys = ix.getValue("accounts").jsonArray
        fun altered(i: Int, entry: JsonObject) {
            val accounts = JsonArray(keys.mapIndexed { index, element -> if (index == i) entry else element })
            f.deny(j.put("swapInstruction", ix.put("accounts", accounts)))
        }
        for ((i, key) in keys.withIndex()) {
            altered(i, key.jsonObject.put("isSigner", JsonPrimitive(i != 0)))
            altered(i, key.jsonObject.put("pubkey", f.p.creator))
        }
        f.deny(j.put("swapInstruction", ix.put("programId", Programs.SYSTEM)))
        f.deny(j.put("swapInstruction", ix.put("accounts", JsonArray(keys + keys.last()))))
        val setup = j.getValue("setupInstructions").jsonArray.single().jsonObject
        f.deny(j.put("setupInstructions", JsonArray(listOf(setup.put("programId", Programs.SYSTEM)))))
    }

    @Test fun watchCanInspectAQuoteButCannotReachReviewOrWallet() = runBlocking<Unit> {
        val f = SwapBank()
        val watch = f.scope.copy(member = null)
        val flow = f.workflow(watch)
        val quote = flow.quote(f.order.copy(scope = watch))
        assertEquals(f.quote.minimum, quote.minimum)
        assertFailsWith<SendStop> { flow.preview(quote, f.base.hash.slot) }
        assertEquals(0, f.walletCalls)
        assertEquals(0, f.mainnetCalls)
        val balances = SwapBalances(listOf(f.base.holding), f.base.hash.slot, false, true)
        val fields = SwapFields().withBalances(balances, 0)
        assertEquals(USDC, fields.sell)
        assertEquals("SOL", fields.buy)
        assertTrue(balances.partial)
    }

    @Test fun marketReferenceExpiresOnEitherClockOrAStaleFlag() {
        val f = SwapBank()
        val sell = ReadingExact(Exact("1"), Source.V_pyth, 90_000, 80_000, stale = false)
        val buy = sell.copy(value = Exact("50"))
        val pair = ReferencePair(sell, buy)
        assertEquals("0.040000000", pair.estimate(f.order, 140_000)?.toPlainString())
        assertNull(pair.estimate(f.order, 140_001))
        assertNull(pair.copy(buy = buy.copy(stale = true)).estimate(f.order, 100_000))
        assertNull(pair.copy(buy = buy.copy(observedAt = 100_001)).estimate(f.order, 100_000))
        assertNull(pair.copy(buy = buy.copy(sourceAt = 100_001)).estimate(f.order, 100_000))
        assertNull(pair.copy(sell = sell.copy(value = Exact("0"))).estimate(f.order, 100_000))
    }
}
