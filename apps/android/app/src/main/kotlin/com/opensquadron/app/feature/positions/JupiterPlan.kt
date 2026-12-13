package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.lamports
import com.opensquadron.app.feature.swap.SwapScope
import java.math.BigDecimal
import java.math.BigInteger
import java.math.BigInteger.ONE
import java.math.BigInteger.ZERO
import java.math.RoundingMode
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.model.Side

internal const val NO_PROPOSER = "Connect a squadron member with permission to initiate proposals."
internal const val ORDER_MOVED = "The price or cost moved outside the review. Refresh for a new quote."
internal const val VENUE_PAUSED = "Jupiter has paused this request. Check the market before trying again."
internal const val UNSUPPORTED_COLLATERAL = "This USDT position needs a different close route. Check it in Jupiter."
internal const val USDC_LIMIT = "The selected vault needs more USDC in its associated account for this plan."
internal const val PENDING_SHORT = "This vault already has a SOL short. Review its size before planning a new one."

internal data class JupiterSnapshot(
    val scope: SwapScope,
    val roster: MultisigAccount,
    val pinned: Accounts,
    val book: JupiterBook,
    val positions: List<JupPosition>,
    val observedAt: Long,
    val usdc: BigInteger?,
) {
    val native = pinned[scope.vault].lamports()
    val next = (roster.transactionIndex.toBigInteger() + ONE).also { require(it.bitLength() <= 64) }.toString()
    val mayPropose = roster.members.singleOrNull { it.key == scope.member?.value }?.let { it.permissions.mask and 1 != 0 } == true
    val solShort = JupContract(scope.vault, JupMarket.SOL, Side.V_short, JupMarket.USD_COIN)
    val heldSol = BigDecimal(native, 9)
    val spot = heldSol * book.mark(JupMarket.SOL).exact
    val perps = positions.filter { it.contract.market == JupMarket.SOL }.fold(BigDecimal.ZERO) { sum, p ->
        val size = BigDecimal(p.size, 6)
        if (p.contract.side == Side.V_short) sum - size else sum + size
    }
    val exposure = spot + perps
    val currentRatio = if (spot.signum() == 0) null else (-perps * BigDecimal(100)).divide(spot, 2, RoundingMode.HALF_EVEN)
    fun rows() = positions.map { book.row(it, observedAt) }.sortedByDescending { it.notionalUsd.decimal() }
    fun close(contract: JupContract, slip: Int, now: Long): JupiterPlan {
        val position = positions.single { it.contract == contract }
        val m = book[contract.market]
        val collateral = book[contract.backing]
        ensureTransfer(contract.backing != JupMarket.USDT, UNSUPPORTED_COLLATERAL)
        ensureTransfer(m.allowClose && collateral.allowClose, VENUE_PAUSED)
        book.requireFresh(contract, now)
        val row = book.row(position, now)
        val mark = book.mark(contract.market).usd6
        return JupiterPlan(contract, null, slip, position.size, position.collateral, mark,
            limitPrice(mark, slip, contract.side == Side.V_short), row.closeFeeUsd!!.decimal().movePointRight(6).toBigIntegerExact(),
            collateral.carryPct(), row.liquidationPrice.decimal().movePointRight(6).toBigIntegerExact(), position,
            row.accruedFeesUsd!!.decimal().movePointRight(6).toBigIntegerExact())
    }

    /** Exposure and sizing are scoped to the selected vault's native SOL. USDC collateral stays separate. */
    fun hedge(inputs: HedgeInputs, slip: Int, now: Long, frozen: JupiterPlan? = null): JupiterPlan {
        val market = book[JupMarket.SOL]
        val backing = book[JupMarket.USD_COIN]
        book.requireFresh(solShort, now)
        ensureTransfer(positions.none { it.contract.market == JupMarket.SOL && it.contract.side == Side.V_short }, PENDING_SHORT)
        ensureTransfer(market.allowOpen && backing.allowOpen, VENUE_PAUSED)
        val mark = book.mark(JupMarket.SOL)
        val entry = mark.usd6
        val size = hedgeSize(native, mark, inputs)
        val notional = frozen?.notional ?: size.notional
        val margin = frozen?.margin ?: size.margin
        ensureTransfer(notional > ZERO && margin > ZERO && margin.bitLength() <= 64 && notional.bitLength() <= 64,
            "The selected fraction rounds to zero or exceeds the venue’s supported size.")
        val theoretical = BigDecimal(native, 9) * BigDecimal(entry) * BigDecimal.valueOf(inputs.ratio.toLong(), 2)
        val gap = (BigDecimal(notional) - theoretical).abs() * BigDecimal(BPS)
        ensureTransfer(gap <= theoretical * BigDecimal(slip) + BigDecimal(entry * 50.toBigInteger()), ORDER_MOVED)
        val liquidity = (backing.owned - backing.locked).max(ZERO) * book.mark(JupMarket.USD_COIN).usd6 / USD
        val cap = market.cap.min((market.shortCap - market.shorts).max(ZERO)).min(liquidity)
        ensureTransfer(notional <= cap, "This amount exceeds available Jupiter capacity. Try a smaller ratio.")
        val fee = market.fee(notional, true, now / 1000)
        ensureTransfer(market.maxLeverage >= inputs.leverageSteps.toBigInteger() * 5000.toBigInteger() &&
            margin > fee && margin - fee >= (notional * BPS).ceilBy(market.maxLeverage),
            "Collateral after fees is too low. Try lower leverage.")
        val hypothetical = JupPosition(solShort, entry, notional, margin - fee, backing.funding.cumulative)
        return JupiterPlan(solShort, inputs, slip, notional, margin, entry, limitPrice(entry, slip, false),
            fee, backing.carryPct(), hypothetical.liquidation(market, backing), null, ZERO)
    }
}

internal data class JupiterPlan(
    val contract: JupContract, val hedge: HedgeInputs?, val slip: Int,
    val notional: BigInteger, val margin: BigInteger, val reference: BigInteger, val limit: BigInteger,
    val fee: BigInteger, val carryPct: BigInteger, val liquidation: BigInteger,
    val position: JupPosition?, val accrued: BigInteger,
) {
    val opening = hedge != null
    val buy = !opening && contract.side == Side.V_short
    val base = notional * BigInteger.TEN.pow(18) / (position?.entry ?: reference)
    val annualCarry get() = BigDecimal(notional, 6) * BigDecimal(carryPct, 11)
    val title = if (opening) "Open SOL short" else
        "Close ${contract.market.symbol} " + if (contract.side == Side.V_long) "long" else "short"

    init {
        require(slip in 0..100 && reference > ZERO && limit == limitPrice(reference, slip, buy))
        require(notional > ZERO && notional.bitLength() <= 64 && margin >= ZERO && margin.bitLength() <= 64)
        require(fee >= ZERO && accrued >= ZERO && liquidation >= ZERO && carryPct <= ZERO)
        if (opening) require(position == null && contract.market == JupMarket.SOL &&
            contract.side == Side.V_short && contract.backing == JupMarket.USD_COIN && margin > fee && accrued == ZERO)
        else require(position != null && position.contract == contract && position.size == notional &&
            position.collateral == margin && contract.backing != JupMarket.USDT)
    }

    fun proceeds(price: BigInteger): BigInteger = margin + requireNotNull(position).pnl(price) - fee - accrued

    fun checkCurrent(now: JupiterPlan) {
        ensureTransfer(contract == now.contract && hedge == now.hedge && position == now.position &&
            slip == now.slip && notional == now.notional && margin == now.margin, JUP_CHANGED)
        ensureTransfer((now.reference - reference).abs() * BPS <= reference * slip.toBigInteger() &&
            (if (buy) now.reference <= limit else now.reference >= limit) && now.fee <= fee, ORDER_MOVED)
    }
}
