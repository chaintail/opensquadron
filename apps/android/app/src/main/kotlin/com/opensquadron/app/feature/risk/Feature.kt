package com.opensquadron.app.feature.risk

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.positions.PortfolioLine
import com.opensquadron.app.feature.positions.PortfolioProjection
import com.opensquadron.app.feature.positions.PositionsFeature
import com.opensquadron.app.feature.positions.decimal
import com.opensquadron.app.feature.positions.freshProjection
import com.opensquadron.app.feature.positions.money
import com.opensquadron.app.feature.positions.percent
import com.opensquadron.app.feature.positions.plain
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
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import java.math.BigDecimal
import opensquadron.chaincore.model.RiskReport

object RiskFeature : Feature {
    override val route = "risk"
    override val title = "Risk"
    override val screenId = "s21"
    override val placement = Placement.Pushed

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        PortfolioProjection<RiskReport>(nav, "treasury risk", fetch = { repositories, address ->
            when (val result = repositories.risk.report(address)) {
                is RepositoryResult.Success -> RepositoryResult.Success(validateRisk(result.value, System.currentTimeMillis()))
                is RepositoryResult.EndpointMismatch -> result
                is RepositoryResult.Failure -> result
                is RepositoryResult.NotFound -> result
                is RepositoryResult.Unavailable -> result
            }
        }) { report, received, now ->
            RiskCards(report, now, received)
            OsButton("View positions", { nav.open(PositionsFeature.route) }, wide = true)
        }
    }
}

@Composable
internal fun RiskCards(report: RiskReport, now: Long, received: Long) {
    if (freshProjection(received, now) && !freshProjection(report.observedAt, now)) {
        Message("This report uses older data. Refresh before relying on the estimates.")
    }
    Panel(Modifier.testTag("s21-summary")) {
        Note("Net asset value · ${Fmt.clock(report.observedAt, now)}")
        Text(report.navUsd.money(), style = MaterialTheme.typography.headlineMedium)
        PortfolioLine("Liquid reserves", report.liquidReservesUsd.money())
        PortfolioLine("At venues", report.heldAtVenuesUsd.money())
        val hasNav = report.navUsd.decimal().signum() > 0
        PortfolioLine("Leverage", if (hasNav) Fmt.leverage(report.leverage.value, Rounding.HalfEven) else "Unavailable")
        PortfolioLine("Margin use", if (hasNav) report.marginUsePct.percent() else "Unavailable")
    }
    Note("The provider covers configured vaults and Jupiter positions by default. Other venues and unpriced holdings can be missing.")
    RunwayCard(report)
    Heading("Exposure")
    Note("Net combines spot and signed positions. Gross counts both directions before offsets.")
    if (report.exposure.isEmpty()) Note("No asset exposures were reported.")
    val concentration = report.concentration.associateBy { it.asset }
    for (line in report.exposure.sortedByDescending { it.grossUsd.decimal() }) {
        Panel(Modifier.testTag("s21-exposure-${line.asset}")) {
            Heading(line.asset)
            PortfolioLine("Net exposure", line.netUsd.money())
            PortfolioLine("Gross exposure", line.grossUsd.money())
            PortfolioLine("Spot", line.spotUsd.money())
            PortfolioLine("Perpetuals", line.perpUsd.money())
            val held = concentration[line.asset]
            if (held != null && report.navUsd.decimal().signum() > 0) {
                val share = held.sharePct.percent()
                Note("Absolute net share of NAV")
                Gauge(held.sharePct.decimal().min(BigDecimal("100")).plain(), "${line.asset} concentration $share", text = share)
            } else Note("Concentration unavailable")
        }
    }
    Heading("Stress tests")
    Note("Each scenario applies the listed price changes to net exposure. Fees, liquidation and slippage can change the outcome.")
    if (report.stress.isEmpty()) Note("No stress scenarios were reported.")
    for (case in report.stress) {
        Panel(Modifier.testTag("s21-scenario-${case.scenario}")) {
            Heading(case.scenario)
            PortfolioLine("Estimated NAV", case.navUsd.money())
            PortfolioLine("Change", case.changeUsd.money() + " · " + case.changePct.percent())
            if (case.moves.isNotEmpty()) {
                var expanded by remember(case) { mutableStateOf(false) }
                TextButton(onClick = { expanded = !expanded }) {
                    Text(if (expanded) "Hide price changes" else "Show price changes")
                }
                if (expanded) for ((asset, change) in case.moves) PortfolioLine(asset, change.percent())
            }
        }
    }
}

@Composable
private fun RunwayCard(report: RiskReport) {
    var text by remember(report) { mutableStateOf(report.monthlySpendUsd?.value.orEmpty()) }
    val focus = LocalFocusManager.current
    val monthly = monthlyAmount(text)
    val estimate = runway(report.liquidReservesUsd.decimal(), monthly)
    Panel {
        Heading("Runway")
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().testTag("s21-spend"), singleLine = true,
            label = { Text("Monthly spend in USD") }, isError = text.isNotEmpty() && monthly == null,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }))
        when {
            text.isNotEmpty() && monthly == null -> Message("Enter a positive decimal amount using up to six decimal places.")
            estimate != null -> Text(estimate, Modifier.testTag("s21-runway"), style = MaterialTheme.typography.titleLarge)
            else -> Note("Enter monthly spend above zero to estimate how long liquid reserves could last.")
        }
        Note("This estimate uses liquid reserves only. Your edits stay on this screen.")
    }
}
