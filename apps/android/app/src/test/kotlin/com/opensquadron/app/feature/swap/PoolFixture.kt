package com.opensquadron.app.feature.swap

import java.nio.ByteBuffer
import java.nio.ByteOrder
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.rpc.Base58

/** Paired synthetic account bytes keyed to the unmodified public Jupiter response. */
internal fun SwapBank.installPoolRows() {
    val keys = quote.swap.keys.map { it.pubkey.value }
    val shared = keys.first() != scope.vault
    var start = if (shared) 12 else 10
    fun token(key: String, mint: String, owner: String) {
        val bytes = ByteBuffer.allocate(165).order(ByteOrder.LITTLE_ENDIAN)
        bytes.put(Base58.address(mint)).put(Base58.address(owner)).putLong(10_000_000_000_000L)
        bytes.put(108, 1)
        rows[key] = base.account(key, 2_039_280L, Programs.TOKEN, bytes.array())
    }
    for (leg in quote.legs) {
        fun key(i: Int) = keys[start + i]
        val program = leg.venue.program
        val pool = leg.pool
        if (leg.venue == SwapVenue.ONE) {
            rows[pool] = base.account(pool, 1, program, ByteArray(80))
            for (i in listOf(4, 9, 10)) token(key(i), leg.input, key(1))
            token(key(5), leg.output, key(1))
            start += 12
        } else {
            val data = ByteArray(240)
            Base58.address(key(8)).copyInto(data, 201)
            rows[pool] = base.account(pool, 1, program, data)
            for (i in listOf(2, 8)) rows[key(i)] = base.account(key(i), 1, program, ByteArray(32))
            token(key(6), leg.input, pool)
            token(key(7), leg.output, pool)
            if (shared) {
                token(key(4), leg.input, keys.first())
                token(key(5), leg.output, keys.first())
            }
            val byreal = leg.venue == SwapVenue.BYREAL
            for (i in if (byreal) listOf(15, 16, 17) else listOf(10, 12, 13)) {
                val tick = ByteBuffer.allocate(48).order(ByteOrder.LITTLE_ENDIAN)
                tick.position(8)
                tick.put(Base58.address(pool)).putInt(fixtureTicks.getValue(key(i)))
                rows[key(i)] = base.account(key(i), 1, program, tick.array())
            }
            start += if (byreal) 21 else 15
        }
    }
}
