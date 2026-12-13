package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.ensureTransfer
import java.math.BigDecimal
import java.math.BigInteger
import java.math.BigInteger.ONE
import java.math.BigInteger.ZERO
import java.math.RoundingMode
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.VenueId

internal val BPS = 10_000.toBigInteger()
internal val USD = 1_000_000.toBigInteger()
internal val SOL = 1_000_000_000.toBigInteger()
private val RATE = SOL
private val BASE_SCALE = BigInteger.TEN.pow(18)
internal fun BigInteger.units(scale: Int = 6) = BigDecimal(this, scale).plain()
internal fun BigInteger.ceilBy(d: BigInteger): BigInteger {
    require(signum() >= 0 && d.signum() > 0)
    return (this + d - ONE) / d
}

// Integer wire units and directed rounding match venue-jupiter/src/read/math.ts.
internal fun CustodyState.hourlyBorrow(): BigInteger {
    val loans = (debt - accrued).max(ZERO).ceilBy(RATE)
    val available = owned + loans
    val used = locked + loans
    if (funding.hourly.signum() != 0) {
        val rate = funding.hourly * RATE / 100_000.toBigInteger()
        return if (available > ZERO) (used * rate).ceilBy(available) else ZERO
    }
    val utilization = if (available > ZERO) used * RATE / available else ZERO
    val target = jump.targetUse
    require(target > ZERO && target < RATE && jump.targetRate >= jump.min)
    val annual = if (utilization <= target) {
        jump.min + ((jump.targetRate - jump.min) * utilization).ceilBy(target)
    } else {
        jump.targetRate + ((jump.max - jump.targetRate).max(ZERO) * (utilization - target)).ceilBy(RATE - target)
    }
    return annual * RATE / BPS / 8760.toBigInteger()
}

internal fun CustodyState.carryPct() = -hourlyBorrow() * 876_000.toBigInteger()

private fun CustodyState.interest(position: JupPosition, seconds: Long): BigInteger {
    val elapsed = (seconds.toBigInteger() - funding.updated.toBigInteger()).max(ZERO)
    val accrued = if (owned > ZERO) (hourlyBorrow() * elapsed).ceilBy(3600.toBigInteger()) else ZERO
    return ((funding.cumulative + accrued - position.interestSnapshot) * position.size).ceilBy(RATE)
}

private fun ImpactWindow.imbalance(change: BigInteger, now: Long): BigInteger {
    if (updated <= 0 || now - updated >= 60) return change
    require(now >= updated)
    val current = (now % 60).toInt()
    val last = (updated % 60).toInt()
    return openInterest.foldIndexed(change) { i, sum, value ->
        val expired = if (current > last) i > last && i <= current else current < last && (i > last || i <= current)
        if (expired) sum else sum + value
    }
}

private fun sqrtUp(n: BigInteger): BigInteger {
    if (n <= ONE) return n
    var x = ONE.shiftLeft((n.bitLength() + 1) / 2)
    while (true) {
        val next = (x + n / x).shiftRight(1)
        if (next >= x) return if (x * x == n) x else x + ONE
        x = next
    }
}

/** The wire exponent is an IEEE-754 setting. Evaluate its exact binary fraction using
 * upward-rounded integer roots, never converting any amount, price or rate to floating point. */
internal fun impactPower(n: BigInteger, d: BigInteger, bits: Int): BigInteger {
    require(bits in 0..0x41000000 && d > ZERO && n >= d)
    if (bits == 0) return ONE
    val exponent = (bits ushr 23) and 255
    require(exponent != 0)
    val denominator = ONE.shiftLeft(150 - exponent)
    val numerator = ((bits and 0x7fffff) or 0x800000).toBigInteger()
    val scale = BigInteger.TEN.pow(36)
    val base = (n * scale).ceilBy(d)
    var product = scale
    repeat((numerator / denominator).toInt()) { product = (product * base).ceilBy(scale) }
    var fraction = numerator % denominator
    var root = base
    while (fraction > ZERO) {
        root = sqrtUp(root * scale)
        fraction = fraction.shiftLeft(1)
        if (fraction >= denominator) {
            product = (product * root).ceilBy(scale)
            fraction -= denominator
        }
    }
    return product.ceilBy(scale)
}

private fun CustodyState.linear(size: BigInteger) = if (scalar > ZERO) (size * BPS).ceilBy(scalar) else ZERO

internal fun CustodyState.fee(size: BigInteger, open: Boolean, seconds: Long): BigInteger {
    var bps = (if (open) increase else decrease) + linear(size)
    val delta = impact.imbalance(if (open) size else -size, seconds).abs()
    if (impact.factor > ZERO && delta > impact.threshold) {
        val extra = impactPower(delta, impact.threshold, impact.exponentBits).ceilBy(impact.factor)
        bps = (bps + extra).min(impact.maxBps)
    }
    return (size * bps).ceilBy(BPS)
}

internal fun JupPosition.liquidation(market: CustodyState, backing: CustodyState): BigInteger {
    require(size > ZERO && market.maxLeverage > ZERO)
    val delta = backing.funding.cumulative - interestSnapshot
    require(delta >= ZERO)
    val required = size * BPS / market.maxLeverage + size * (market.decrease + market.linear(size)) / BPS +
        delta * size / RATE
    val movement = (required - collateral).abs() * entry / size
    val increases = if (contract.side == Side.V_long) required > collateral else required <= collateral
    return if (increases) entry + movement else (entry - movement).max(ZERO)
}

internal fun JupPosition.pnl(mark: BigInteger) =
    size * (if (contract.side == Side.V_long) mark - entry else entry - mark) / entry

internal data class JupiterBook(
    val custody: Map<JupMarket, CustodyState>, val marks: Map<JupMarket, VenueMark>, val requestLife: Long,
) {
    fun mark(symbol: JupMarket) = marks.getValue(symbol)
    operator fun get(symbol: JupMarket) = custody.getValue(symbol)
    fun requireFresh(contract: JupContract, now: Long) {
        ensureTransfer(mark(contract.market).fresh(now) && mark(contract.backing).fresh(now), MARK_STALE)
    }

    fun row(position: JupPosition, now: Long): PerpPosition = with(position) {
        val market = this@JupiterBook[contract.market]
        val backing = this@JupiterBook[contract.backing]
        val current = mark(contract.market).usd6
        val unrealized = pnl(current)
        val accrued = backing.interest(position, now / 1000)
        val closeFee = market.fee(size, false, now / 1000)
        val equity = collateral + unrealized - accrued
        val maintenance = (size * BPS).ceilBy(market.maxLeverage) + closeFee
        val leverage = if (equity > ZERO) (size * USD).ceilBy(equity) else ZERO
        val coverage = equity.max(ZERO) * USD / maintenance
        PerpPosition(VenueId.V_jupiter, contract.market.symbol, contract.side, Address(contract.position),
            Address(contract.vault), Exact((size * BASE_SCALE / entry).units(18)), Exact(size.units()), Exact(entry.units()),
            Exact(current.units()), Exact(collateral.units()), Exact(unrealized.units()), Exact(liquidation(market, backing).units()),
            Exact(leverage.units()), Exact(coverage.units()), collateralMint = Address(contract.backing.mint),
            accruedFeesUsd = Exact(accrued.units()), closeFeeUsd = Exact(closeFee.units()), equityUsd = Exact(equity.units()))
    }
}

internal data class HedgeInputs(val ratio: Int, val leverageSteps: Int) {
    init { require(ratio in 1..100 && leverageSteps in 1..6) }
    val leverage get() = BigDecimal(leverageSteps).divide(BigDecimal(2)).plain()
}

internal data class HedgeSize(val lots: BigDecimal, val notional: BigInteger, val margin: BigInteger)

internal fun hedgeSize(native: BigInteger, mark: VenueMark, inputs: HedgeInputs): HedgeSize {
    require(native >= ZERO && native.bitLength() <= 64)
    val lots = (BigDecimal(native, 9) * BigDecimal.valueOf(inputs.ratio.toLong(), 2)).setScale(2, RoundingMode.HALF_EVEN)
    val notional = (lots * mark.exact).setScale(6, RoundingMode.HALF_EVEN).unscaledValue()
    val halfDollar = 500_000.toBigInteger()
    // At a leverage of n / 2, the next whole half-dollar is ceil(4 * notional / n).
    val margin = (notional * 4.toBigInteger()).ceilBy(USD * inputs.leverageSteps.toBigInteger()) * halfDollar
    return HedgeSize(lots, notional, margin)
}

internal fun limitPrice(mark: BigInteger, slip: Int, buy: Boolean): BigInteger {
    require(slip in 0..100 && mark > ZERO)
    return (if (buy) mark * (BPS + slip.toBigInteger()) / BPS
            else (mark * (BPS - slip.toBigInteger())).ceilBy(BPS)).also { require(it > ZERO && it.bitLength() <= 64) }
}
