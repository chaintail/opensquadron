package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import java.math.BigInteger
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

// G-S1 exact-in adapter accounts. No intermediate mint, reserve, fee, pool or tick comes from a
// website label. Mutable pool state is checked at every read and execution effects are simulated.
private const val DEPTH = "The pool can’t cover this swap’s minimum. Request a new quote."
private val oneSides = mapOf(
    USDC to listOf("AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7",
        "DhqdGGgkAnj8AYqh2zbb8JRS3bfZZ8j2JQTQZ739moCk", "52ZjrBJDGueUBegcdknHZcwa5bnAiJcAJ65hgymxDdRB"),
    WRAPPED_SOL to listOf("HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV",
        "GswwnegnBMWEuEsptDCBDmRB9YtG5zjetTSw7RunUQMY", "DuFXxPxAyJhHj4gMpE8As1Ta4nSSVXv8xfEDRrWQmJ9G"),
)
private val byrealExtras = mapOf(
    USDC to "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" to "HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM",
    WRAPPED_SOL to "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
)

private fun ByteArray.address(at: Int): String {
    ensureTransfer(size >= at + 32, NO_ROUTE)
    return Base58.encode(copyOfRange(at, at + 32))
}

private fun Accounts.owned(key: String, owner: String): ByteArray {
    val row = this[key]
    ensureTransfer(row != null && !row.executable && row.owner.value == owner, NO_ROUTE)
    return requireNotNull(row).bytes()
}

private fun Accounts.reserve(
    key: String,
    mint: String,
    vault: String,
    owner: String? = null,
    required: BigInteger = BigInteger.ONE,
) {
    val data = owned(key, Programs.TOKEN)
    ensureTransfer(data.size == 165 && data[108] == 1.toByte() && data.address(0) == mint &&
        data.address(32) != vault && (owner == null || data.address(32) == owner), NO_ROUTE)
    val amount = BigInteger(1, data.copyOfRange(64, 72).reversedArray())
    ensureTransfer(amount >= required, DEPTH)
}

private fun Accounts.onePool(keys: List<String>, leg: RouteLeg, vault: String, minimum: BigInteger) {
    ensureTransfer(leg.input in oneSides && leg.output in oneSides && leg.input != leg.output, NO_ROUTE)
    val side = oneSides.getValue(leg.input)
    ensureTransfer(keys[1] == "5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki" &&
        keys[2] == "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2" &&
        keys[3] == "Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM" && keys[4] == side[0] &&
        keys[5] == oneSides.getValue(leg.output)[0] && keys[9] == side[1] && keys[10] == side[2], NO_ROUTE)
    reserve(keys[4], leg.input, vault)
    reserve(keys[5], leg.output, vault, required = minimum)
    for (i in listOf(9, 10)) reserve(keys[i], leg.input, vault, required = BigInteger.ZERO)
}

private fun Accounts.concentrated(keys: List<String>, leg: RouteLeg, vault: String, minimum: BigInteger) {
    val program = leg.venue.program
    val byreal = leg.venue == SwapVenue.BYREAL
    fun pda(seed: String, vararg keys: String): String = Pda.findProgramAddress(
        listOf(seed.toByteArray()) + keys.map { Base58.address(it) }, program).first
    val (first, second) = listOf(leg.input, leg.output).sortedBy { BigInteger(1, Base58.address(it)) }
    val pool = pda("pool", keys[2], first, second)
    val bitmap = pda("pool_tick_array_bitmap_extension", pool)
    ensureTransfer(leg.pool == pool && keys[6] == pda("pool_vault", pool, leg.input) &&
        keys[7] == pda("pool_vault", pool, leg.output) && keys[if (byreal) 14 else 11] == bitmap, NO_ROUTE)
    val data = owned(pool, program)
    owned(keys[2], program)
    owned(keys[8], program)
    if (this[bitmap] != null) owned(bitmap, program)
    if (byreal) {
        ensureTransfer(keys[8] == pda("observation", pool) &&
            keys[18] == byrealExtras[first] && keys[19] == byrealExtras[second], NO_ROUTE)
    } else ensureTransfer(data.address(201) == keys[8], NO_ROUTE)
    reserve(keys[6], leg.input, vault, pool)
    reserve(keys[7], leg.output, vault, pool, minimum)
    val ticks = (if (byreal) listOf(15, 16, 17) else listOf(10, 12, 13)).map { keys[it] }
    ensureTransfer((ticks + listOf(keys[2], pool, keys[6], keys[7], keys[8], bitmap)).distinct().size == 9, NO_ROUTE)
    for (key in ticks) {
        val tick = owned(key, program)
        ensureTransfer(tick.size >= 44 && tick.address(8) == pool, NO_ROUTE)
        val start = tick.copyOfRange(40, 44).reversedArray()
        val address = Pda.findProgramAddress(listOf("tick_array".toByteArray(), Base58.address(pool), start), program)
        ensureTransfer(address.first == key, NO_ROUTE)
    }
}

internal fun Accounts.checkPools(quote: SwapQuote) {
    val keys = quote.swap.keys.map { it.pubkey.value }
    var offset = if (keys.first() == quote.order.scope.vault) 10 else 12
    for ((i, leg) in quote.legs.withIndex()) {
        val minimum = if (i == quote.legs.lastIndex) BigInteger(quote.minimum) else BigInteger.ONE
        val length = when (leg.venue) {
            SwapVenue.ONE -> 12
            SwapVenue.BYREAL -> 21
            SwapVenue.RAYDIUM -> 15
        }
        val accounts = keys.subList(offset, offset + length)
        val vault = quote.order.scope.vault
        if (leg.venue == SwapVenue.ONE) onePool(accounts, leg, vault, minimum)
        else {
            if (keys.first() != vault) {
                reserve(accounts[4], leg.input, vault, keys.first(), BigInteger.ZERO)
                reserve(accounts[5], leg.output, vault, keys.first(), BigInteger.ZERO)
            }
            concentrated(accounts, leg, vault, minimum)
        }
        offset += length
    }
}
