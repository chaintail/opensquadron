package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.squadrons.readableLabel
import com.opensquadron.app.ui.kit.GaugeTone
import java.math.BigDecimal
import java.math.RoundingMode
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.rpc.Base58

internal data class PositionRow(val vault: Int, val position: PerpPosition) {
    val settled = position.pending == null || position.pending is SettlementFilled
    val coverage = if (settled && position.venue != VenueId.V_percolator)
        position.health.decimal().movePointRight(2) else null
    val tone = coverage?.let {
        when {
            it >= BigDecimal("150") -> GaugeTone.Pass
            it >= BigDecimal("120") -> GaugeTone.Review
            else -> GaugeTone.Stop
        }
    }
}

internal data class VenuePositions(
    val venue: VenueId,
    val rows: List<PositionRow>,
    val equity: BigDecimal?,
    val pnl: BigDecimal?,
    val gross: BigDecimal?,
) {
    val name = when (venue) {
        VenueId.V_jupiter -> "Jupiter"
        VenueId.V_phoenix -> "Phoenix"
        VenueId.V_percolator -> "Percolator"
    }
    val leverage = if (gross != null && equity != null && equity.signum() > 0)
        gross.divide(equity, 2, RoundingMode.HALF_EVEN) else null
}

/** A Phoenix account can appear in several markets with the same account equity. Sum independent
 * accounts once, keep unsettled requests separate and never fill in missing fees with zero. */
private fun accountEquity(rows: List<PerpPosition>): BigDecimal? {
    val supplied = rows.mapNotNull { it.equityUsd?.decimal() }
    if (supplied.isNotEmpty()) {
        require(supplied.size == rows.size && supplied.all { it.compareTo(supplied.first()) == 0 })
        return supplied.first()
    }
    val collateral = rows.first().collateralUsd.decimal()
    require(rows.all { it.collateralUsd.decimal().compareTo(collateral) == 0 })
    return rows.fold(collateral) { value, row ->
        val fees = row.accruedFeesUsd?.decimal() ?: return null
        value + row.unrealizedPnlUsd.decimal() - fees
    }
}

internal fun projectPositions(multisig: Address, positions: List<PerpPosition>): List<VenuePositions> {
    if (positions.isEmpty()) return emptyList()
    val owners = positions.map { it.owner }.toSet()
    val vaults = mutableMapOf<Address, Int>()
    for (i in 0..255) {
        val address = vaultAddress(multisig, i)
        if (address in owners) vaults[address] = i
        if (vaults.size == owners.size) break
    }
    require(vaults.keys == owners && positions.distinctBy { listOf(it.venue, it.account, it.symbol, it.side) }
        .size == positions.size)
    for (p in positions) {
        Base58.address(p.account.value)
        p.collateralMint?.let { Base58.address(it.value) }
        require(p.symbol.isNotBlank() && p.symbol == readableLabel(p.symbol, 32))
        require(listOf(p.sizeBase, p.notionalUsd, p.markPrice, p.entryPrice, p.liquidationPrice, p.leverage)
            .all { it.decimal().signum() >= 0 })
        listOfNotNull(p.collateralUsd, p.unrealizedPnlUsd, p.closeFeeUsd, p.equityUsd, p.accruedFeesUsd, p.health)
            .forEach { it.decimal() }
    }
    return positions.groupBy { it.venue }.map { (venue, group) ->
        val rows = group.map { PositionRow(vaults.getValue(it.owner), it) }
        val settled = rows.filter { it.settled }.map { it.position }
        val accounts = settled.groupBy { it.account }.values
        val equity = accounts.map { account ->
            require(account.map { it.owner }.distinct().size == 1)
            accountEquity(account)
        }
        VenuePositions(venue, rows,
            if (equity.isEmpty() || null in equity) null else equity.filterNotNull().fold(BigDecimal.ZERO) { sum, value -> sum + value },
            if (settled.isEmpty()) null else settled.sumOf { it.unrealizedPnlUsd.decimal() },
            if (settled.isEmpty()) null else settled.sumOf { it.notionalUsd.decimal() })
    }
}
