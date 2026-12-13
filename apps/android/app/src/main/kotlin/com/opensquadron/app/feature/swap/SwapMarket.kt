package com.opensquadron.app.feature.swap

import com.opensquadron.app.data.api.MarketRepository
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.squadrons.STOP
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import kotlin.coroutines.cancellation.CancellationException
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.ReadingExact

internal data class ReferencePair(val sell: ReadingExact, val buy: ReadingExact) {
    private fun times() = listOfNotNull(sell.sourceAt, sell.observedAt, buy.sourceAt, buy.observedAt)
    val source: String get() = listOf(sell.source, buy.source).distinct().joinToString(" / ") {
        it.name.removePrefix("V_")
    }
    val at get() = times().minOrNull()!!

    /** Market data is display-only and cannot relax an on-chain minimum. */
    fun estimate(order: SwapOrder, now: Long): BigDecimal? {
        if (sell.stale || buy.stale || times().any { it !in 1..now || now - it > 60_000L }) return null
        val input = sell.value.value.toBigDecimalOrNull()?.takeIf { it.signum() > 0 } ?: return null
        val output = buy.value.value.toBigDecimalOrNull()?.takeIf { it.signum() > 0 } ?: return null
        val amount = BigDecimal(BigInteger(order.amount), order.sell.decimals)
        return (amount * input).divide(output, order.buy.decimals, RoundingMode.DOWN).takeIf { it.signum() > 0 }
    }
}

internal suspend fun MarketRepository.reference(order: SwapOrder): ReferencePair? {
    val a = AssetMint(order.sell.mint)
    val b = AssetMint(order.buy.mint)
    val read = try {
        prices(listOf(a, b))
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        return null
    }
    return when (read) {
        is RepositoryResult.Success -> ReferencePair(read.value[a] ?: return null, read.value[b] ?: return null)
        is RepositoryResult.EndpointMismatch -> throw SendStop(STOP)
        else -> null
    }
}
