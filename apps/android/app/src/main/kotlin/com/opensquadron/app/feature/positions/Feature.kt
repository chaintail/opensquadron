package com.opensquadron.app.feature.positions

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.risk.RiskFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.Gauge
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import java.math.BigDecimal
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.SettlementRefundPending
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.VenueId

object PositionsFeature : Feature {
    override val route = "positions"
    override val title = "Positions"
    override val screenId = "s19"
    override val placement = Placement.Pushed

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        PositionDestination(nav) { done -> ProviderReport(nav, done) }
    }
}

@Composable
private fun ProviderReport(nav: ShellNavigator, done: () -> Unit) {
        PortfolioProjection<List<VenuePositions>>(nav, "positions", fetch = { repositories, address ->
            when (val result = repositories.positions.list(address)) {
                is RepositoryResult.Success -> RepositoryResult.Success(projectPositions(address, result.value))
                is RepositoryResult.EndpointMismatch -> result
                is RepositoryResult.Failure -> result
                is RepositoryResult.NotFound -> result
                is RepositoryResult.Unavailable -> result
            }
        }) { venues, _, now ->
            OsButton("Back to Jupiter", done, wide = true)
            PositionCards(venues, now)
            OsButton("View risk", { nav.open(RiskFeature.route) }, wide = true)
        }
}

@Composable
internal fun PositionCards(venues: List<VenuePositions>, now: Long) {
    if (venues.isEmpty()) {
        Panel {
            Heading("No positions reported")
            Note("The portfolio provider checks Jupiter by default. Check other venues separately.")
        }
        return
    }
    Note("Read only · The report has no individual mark times. Check current prices before trading.")
    for (venue in venues) {
        Heading(venue.name)
        Panel(Modifier.testTag("s19-${venue.name}")) {
            Note("Margin equity")
            Text(venue.equity?.money() ?: "Unavailable", style = MaterialTheme.typography.headlineMedium)
            PortfolioLine("Unrealized PnL", venue.pnl?.money() ?: "Unavailable")
            PortfolioLine("Gross notional", venue.gross?.money() ?: "Unavailable")
            PortfolioLine("Effective leverage", venue.leverage?.let { it.plain() + "×" } ?: "Unavailable")
            if (venue.venue == VenueId.V_phoenix) Note("Shared margin is counted once per trader account.")
            if (venue.rows.any { !it.settled }) Note("Unsettled requests are excluded from these totals.")
        }
        for (row in venue.rows) PositionCard(row, now)
    }
    Note("Only reported venues and vaults appear here. Use Jupiter on this phone to check a close, or review Phoenix on the web.")
}

@Composable
internal fun PositionCard(row: PositionRow, now: Long, action: @Composable () -> Unit = {}) {
    val p = row.position
    val side = if (p.side == Side.V_long) "Long" else "Short"
    val handler = LocalUriHandler.current
    var failed by remember(p.account) { mutableStateOf(false) }
    var expanded by remember(p) { mutableStateOf(false) }
    Panel(Modifier.testTag("s19-row-${p.account.value}")) {
        Heading("${p.symbol} · $side")
        Note("Vault ${row.vault}")
        when (val settlement = p.pending) {
            null, is SettlementFilled -> Unit
            is SettlementPending -> {
                ToneTag(TagTone.Review, if (now >= settlement.expiresAt) "Check expired request" else "Settlement pending")
                KeyText(settlement.request.value, full = true)
            }
            is SettlementRefundPending -> {
                ToneTag(TagTone.Review, "Refund pending")
                KeyText(settlement.request.value, full = true)
            }
            is SettlementRefunded -> ToneTag(TagTone.Review, "Refunded")
            is SettlementFailed -> ToneTag(TagTone.Stop, "Settlement failed")
        }
        PortfolioLine(if (row.settled) "Position size" else "Requested size", "${p.sizeBase.value} ${p.symbol}")
        PortfolioLine("Notional", p.notionalUsd.money())
        if (row.settled) {
            PortfolioLine("Unrealized PnL", p.unrealizedPnlUsd.money())
            PortfolioLine(if (p.venue == VenueId.V_phoenix) "Shared collateral" else "Collateral", p.collateralUsd.money())
            PortfolioLine("Entry price", p.entryPrice.money())
            PortfolioLine("Mark price", p.markPrice.money())
            PortfolioLine("Liquidation price", if (p.liquidationPrice.decimal().signum() > 0)
                p.liquidationPrice.money() else "Unavailable")
            if (row.coverage != null && row.tone != null) {
                val text = Fmt.percent(row.coverage.plain(), 0, Rounding.Floor)
                Note("Maintenance coverage")
                Gauge(row.coverage.max(BigDecimal.ZERO).min(BigDecimal("200")).divide(BigDecimal("2")).plain(),
                    "Maintenance coverage $text", Modifier.testTag("s19-coverage"), tone = row.tone, text = text)
                if (row.coverage < BigDecimal("100")) Message("Equity is below the maintenance requirement.")
                else if (row.coverage < BigDecimal("150")) Note("A small price move can reduce the remaining cushion.")
            }
        } else Note("Check the venue for settlement before treating this as an open position.")
        TextButton(onClick = { expanded = !expanded }, Modifier.testTag("s19-details")) {
            Text(if (expanded) "Hide details" else "Fees and accounts")
        }
        if (expanded) {
            if (row.settled) {
                PortfolioLine("Accrued fees", p.accruedFeesUsd?.money() ?: "Unavailable")
                PortfolioLine("Estimated close fee", p.closeFeeUsd?.money() ?: "Unavailable")
                Note("Collateral is shown in USD. Actual token proceeds depend on fees, price and settlement.")
                p.collateralMint?.let {
                    Note("Collateral mint")
                    KeyText(it.value, full = true)
                }
            }
            Note("Vault owner")
            KeyText(p.owner.value, full = true)
            Note("Position account")
            KeyText(p.account.value, full = true)
            TextButton(onClick = {
                failed = runCatching { handler.openUri("https://explorer.solana.com/address/${p.account.value}") }.isFailure
            }) { Text("View account on Solana Explorer") }
            if (failed) Message("Couldn’t open Explorer. Copy the position account to check it.")
        }
        action()
    }
}
