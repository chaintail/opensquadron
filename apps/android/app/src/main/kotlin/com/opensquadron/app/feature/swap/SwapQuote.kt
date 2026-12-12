package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal data class RouteLeg(val venue: SwapVenue, val pool: String, val input: String, val output: String)

internal data class SwapQuote(
    val order: SwapOrder,
    val outRaw: String,
    val minimum: String,
    val legs: List<RouteLeg>,
    val impact: BigDecimal?,
    val swap: Ix,
    val setup: List<Ix>,
    val cleanup: Ix?,
    val tables: List<String>,
    val slot: Long?,
    val requestedAt: Long,
) {
    val path get() = legs.joinToString(" → ") { it.venue.label }
    val rate: String get() {
        val sell = BigDecimal(BigInteger(order.amount), order.sell.decimals)
        val buy = BigDecimal(BigInteger(outRaw), order.buy.decimals)
        val result = buy.divide(sell, 10, RoundingMode.DOWN)
        return if (result.signum() == 0) "<0.0000000001" else result.stripTrailingZeros().toPlainString()
    }
    fun fresh(elapsed: Long) = elapsed >= requestedAt && elapsed - requestedAt < QUOTE_MS

    /** A refresh tests market drift. It never supplies replacement signing bytes. */
    fun checkRefresh(next: SwapQuote, elapsed: Long) {
        ensureTransfer(fresh(elapsed) && next.fresh(elapsed) && next.requestedAt >= requestedAt &&
            sameRoute(next) && BigInteger(next.outRaw) >= BigInteger(minimum) &&
            BigInteger(outRaw) >= BigInteger(next.minimum) &&
            (next.slot == null || slot == null || next.slot >= slot), STALE_ROUTE)
    }

    /** Allow only a changed output quote. Route bytes, roles and every account remain bound. */
    fun sameRoute(next: SwapQuote): Boolean {
        if (next.order != order || next.legs != legs || next.setup != setup || next.cleanup != cleanup ||
            next.swap.keys != swap.keys || next.swap.programId != swap.programId) return false
        val original = Base64.getDecoder().decode(swap.dataB64)
        val refreshed = Base64.getDecoder().decode(next.swap.dataB64)
        val outAt = if (original.first() == 0xd1.toByte()) 17 else 16
        return original.size == refreshed.size && original.indices.all {
            it in outAt until outAt + 8 || original[it] == refreshed[it]
        }
    }

    fun instructions(): List<TransactionInstruction> = checkedInstructions(this)
}

private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.also { require(it.isString) }.content
private fun JsonObject.address(key: String) = text(key).also { Base58.address(it) }
private fun JsonObject.bool(key: String) = getValue(key).jsonPrimitive.also { require(!it.isString) }.content.toBooleanStrict()
private fun JsonObject.raw(key: String) = text(key).also {
    require(it.matches(Regex("[1-9][0-9]{0,19}")) && BigInteger(it).bitLength() <= 64)
}

private fun JsonElement.ix(): Ix {
    val value = jsonObject
    val keys = value.getValue("accounts").jsonArray
    require(keys.size <= 64)
    val data = value.text("data")
    require(data.length <= 1024 && Base64.getEncoder().encodeToString(Base64.getDecoder().decode(data)) == data)
    return Ix(Address(value.address("programId")), keys.map {
        val key = it.jsonObject
        IxKey(Address(key.address("pubkey")), key.bool("isSigner"), key.bool("isWritable"))
    }, data)
}

private fun JsonObject.legs(order: SwapOrder, outRaw: String): List<RouteLeg> {
    val plan = getValue("routePlan").jsonArray
    require(plan.size in 1..3 && (order.venue == null || plan.size == 1))
    var previous = order.sell.spl
    var amount = order.amount
    val mints = mutableSetOf(previous)
    val pools = mutableSetOf<String>()
    val legs = plan.map { value ->
        val step = value.jsonObject
        ensureTransfer(step["bps"] == JsonPrimitive(10_000) && step["percent"] == JsonPrimitive(100),
            "Split routes aren’t supported. Choose a single venue or try a smaller amount.")
        val swap = step.getValue("swapInfo").jsonObject
        val venue = SwapVenue.entries.single { it.label == swap.text("label") }
        val pool = swap.address("ammKey")
        val output = swap.address("outputMint")
        require((order.venue == null || venue == order.venue) && pools.add(pool) && mints.add(output))
        require(swap.address("inputMint") == previous && swap.raw("inAmount") == amount)
        val leg = RouteLeg(venue, pool, previous, output)
        amount = swap.raw("outAmount")
        previous = output
        leg
    }
    require(previous == order.buy.spl && amount == outRaw)
    return legs
}

/** Only the publicly specified exact-in V2 build shape is admitted. Never deserialize a transaction,
 * accept a server blockhash, or copy compute-budget, tip, or provider lookup bytes into a proposal. */
internal fun parseQuote(order: SwapOrder, payload: String, requestedAt: Long): SwapQuote {
    try {
        require(payload.length in 1..196_608 && requestedAt >= 0)
        val row = Json.parseToJsonElement(payload).jsonObject
        require(row.text("swapMode") == "ExactIn" && row["transactionVersion"] == JsonPrimitive(0))
        require(row.address("inputMint") == order.sell.spl && row.address("outputMint") == order.buy.spl &&
            row.raw("inAmount") == order.amount && row["slippageBps"] == JsonPrimitive(order.slippage))
        val out = row.raw("outAmount")
        val floor = JupiterSwap.minimumOutRaw(BigInteger(out), order.slippage)
        val threshold = BigInteger(row.raw("otherAmountThreshold"))
        // The router reports a ceiling. The program guarantees only the floor.
        require(floor.signum() > 0 && threshold in floor..floor.add(BigInteger.ONE) && threshold <= BigInteger(out))
        val legs = row.legs(order, out)
        val impact = row["priceImpactPct"]?.takeUnless { it == JsonNull }?.let {
            val text = row.text("priceImpactPct")
            require(text.matches(Regex("-?[0-9]{1,4}([.][0-9]{1,36})?")))
            BigDecimal(text).movePointRight(2)
        }
        require(listOf("platformFee", "tipInstruction", "tokenLedgerInstruction", "transaction", "swapTransaction")
            .all { row[it] == null || row[it] == JsonNull })
        require(row.getValue("otherInstructions").jsonArray.isEmpty())
        val budget = row.getValue("computeBudgetInstructions").jsonArray
        require(budget.size <= 2 && budget.all {
            val ix = it.ix()
            ix.programId.value == "ComputeBudget111111111111111111111111111111" && ix.keys.isEmpty()
        })
        val setup = row.getValue("setupInstructions").jsonArray
        require(setup.size <= 4)
        val tables = row["addressesByLookupTableAddress"]?.takeUnless { it == JsonNull }
            ?.jsonObject?.keys?.toList().orEmpty()
        require(tables.size <= 4)
        tables.forEach { Base58.address(it) }
        val slot = row["contextSlot"]?.let {
            require(!it.jsonPrimitive.isString)
            it.jsonPrimitive.content.toLong().also { value -> require(value in 1..9_007_199_254_740_991L) }
        }
        return SwapQuote(order, out, floor.toString(), legs, impact, row.getValue("swapInstruction").ix(),
            setup.map { it.ix() }, row["cleanupInstruction"]?.takeUnless { it == JsonNull }?.ix(),
            tables, slot, requestedAt).also { it.instructions() }
    } catch (stop: SendStop) {
        throw stop
    } catch (_: Exception) {
        throw SendStop(NO_ROUTE)
    }
}
