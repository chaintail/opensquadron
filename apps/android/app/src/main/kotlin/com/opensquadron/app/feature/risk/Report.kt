package com.opensquadron.app.feature.risk

import com.opensquadron.app.feature.positions.decimal
import com.opensquadron.app.feature.squadrons.readableLabel
import java.math.BigDecimal
import java.math.RoundingMode
import opensquadron.chaincore.model.RiskReport

private fun name(value: String) = value.isNotBlank() && value == readableLabel(value, 96)
private fun BigDecimal.equal(other: BigDecimal) = compareTo(other) == 0
private fun percent(amount: BigDecimal, nav: BigDecimal): BigDecimal =
    amount.movePointRight(2).divide(nav, 8, RoundingMode.HALF_EVEN)

/** Match the server's eight-place risk arithmetic. Reject internally inconsistent venue exposure,
 * stress rows or identities instead of showing apparently precise figures for the wrong inputs. */
internal fun validateRisk(report: RiskReport, now: Long): RiskReport {
    val nav = report.navUsd.decimal()
    require(report.observedAt in 1..now && nav.signum() >= 0 && report.liquidReservesUsd.decimal().signum() >= 0)
    require(report.leverage.decimal().signum() >= 0 && report.marginUsePct.decimal().signum() >= 0)
    report.heldAtVenuesUsd.decimal()
    require(listOfNotNull(report.monthlySpendUsd, report.runwayMonths).all { it.decimal().signum() >= 0 })
    val assets = report.exposure.associateBy { it.asset }
    require(assets.size == report.exposure.size && assets.keys.all(::name))
    for (line in report.exposure) {
        val spot = line.spotUsd.decimal()
        val perp = line.perpUsd.decimal()
        val net = line.netUsd.decimal()
        require(net.equal(spot + perp) && line.grossUsd.decimal() >= spot.abs() + perp.abs())
        val share = line.navSharePct.decimal()
        if (nav.signum() > 0) require(share.equal(percent(net, nav)))
    }
    require(report.concentration.distinctBy { it.asset }.size == report.concentration.size)
    for (holding in report.concentration) {
        val exposure = assets.getValue(holding.asset)
        require(holding.sharePct.decimal().equal(exposure.navSharePct.decimal().abs()))
    }
    require(report.stress.distinctBy { it.scenario }.size == report.stress.size)
    for (row in report.stress) {
        require(nav.signum() > 0 && name(row.scenario))
        require(row.moves.all { (asset, move) -> name(asset) && move.decimal() >= BigDecimal("-100") })
        val change = report.exposure.sumOf { line ->
            (row.moves[line.asset]?.decimal() ?: BigDecimal.ZERO) * line.netUsd.decimal()
        }.movePointLeft(2)
        require(change.equal(row.changeUsd.decimal()) && (nav + change).equal(row.navUsd.decimal()) &&
            percent(change, nav).equal(row.changePct.decimal()))
    }
    return report
}

internal fun monthlyAmount(input: String): BigDecimal? {
    if (!input.matches(Regex("(0|[1-9][0-9]{0,29})([.][0-9]{1,6})?"))) return null
    return BigDecimal(input)
}

/** The local scenario uses only liquid reserves. No spending input leaves this screen. */
internal fun runway(reserves: BigDecimal, monthly: BigDecimal?): String? {
    if (monthly == null || monthly.signum() <= 0 || reserves.signum() < 0) return null
    val months = reserves.divide(monthly, 2, RoundingMode.DOWN)
    if (months.signum() == 0 && reserves.signum() > 0) return "<0.01 months"
    return if (months.equal(BigDecimal.ONE)) "1 month" else months.stripTrailingZeros().toPlainString() + " months"
}
