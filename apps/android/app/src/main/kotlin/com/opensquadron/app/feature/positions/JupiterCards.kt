package com.opensquadron.app.feature.positions

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.proposals.Segments
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.U64

private fun VenueMark.label(now: Long): String {
    val time = Fmt.clock(timestamp, now)
    return if (fresh(now)) "Doves oracle · $time · ${(now - timestamp) / 1000}s ago"
        else "Mark unavailable or stale · $time"
}

@Composable
internal fun LargeAmount(text: String, tag: String) {
    Text(text, Modifier.testTag(tag), style = MaterialTheme.typography.headlineMedium.copy(fontFeatureSettings = "tnum"))
}

@Composable
internal fun JupiterPortfolio(snapshot: JupiterSnapshot, now: Long, nav: ShellNavigator, close: (JupContract) -> Unit) {
    val rows = remember(snapshot) { snapshot.rows() }
    val mark = snapshot.book.mark(JupMarket.SOL)
    val fresh = mark.fresh(now)
    Panel(Modifier.testTag("s19-exposure")) {
        Note("Net SOL exposure · Jupiter and vault ${snapshot.scope.vaultIndex}")
        LargeAmount(snapshot.exposure.money(), "s19-net")
        PortfolioLine("Native SOL", "${snapshot.heldSol.plain()} SOL")
        PortfolioLine("SOL perps", snapshot.perps.money())
        PortfolioLine("Hedge ratio", snapshot.currentRatio?.let { "${it.plain()}%" } ?: "No spot balance")
        PortfolioLine("SOL mark", "${mark.exact.plain()} USD")
        Note(mark.label(now))
        if (!fresh) Message(MARK_STALE)
        Note("One vault only. Other venues, wrapped SOL and staking balances are excluded.")
        KeyText(snapshot.scope.vault)
    }
    if (!snapshot.mayPropose) PositionPermission(nav)
    if (rows.isEmpty()) {
        Heading("No open Jupiter positions")
        Note("Both providers returned no open SOL, BTC or ETH position for this vault. A pending request may still settle.")
    } else {
        val total = rows.sumOf { it.notionalUsd.decimal() }
        val equity = rows.sumOf { requireNotNull(it.equityUsd).decimal() }
        Panel {
            Heading("Jupiter Perps")
            PortfolioLine("Margin equity", equity.money())
            PortfolioLine("Unrealized PnL", rows.sumOf { it.unrealizedPnlUsd.decimal() }.money())
            PortfolioLine("Gross notional", total.money())
            PortfolioLine("Effective leverage", if (equity.signum() > 0)
                total.divide(equity, 2, RoundingMode.HALF_EVEN).plain() + "×" else "Unavailable")
            Note("Accrued borrowing is deducted from equity. Closing fees are separate.")
        }
        for (p in rows) {
            val contract = snapshot.positions.single { it.contract.position == p.account.value }.contract
            PositionCard(PositionRow(snapshot.scope.vaultIndex, p), now) {
                val source = snapshot.book.mark(contract.market)
                Note(source.label(now))
                val backing = snapshot.book[contract.backing]
                when {
                    contract.backing == JupMarket.USDT -> Note(UNSUPPORTED_COLLATERAL)
                    !snapshot.book[contract.market].allowClose || !backing.allowClose -> Message(VENUE_PAUSED)
                    else -> {
                        if (!source.fresh(now) || !snapshot.book.mark(contract.backing).fresh(now)) Message(MARK_STALE)
                        PortfolioLine("Collateral", contract.backing.symbol)
                        PortfolioLine("Carry APR", "${backing.carryPct().units(9)}%")
                        OsButton("Review full close", { close(contract) }, Modifier.testTag("s19-close-${p.account.value}"),
                            wide = true)
                    }
                }
            }
        }
    }
    Note("Two providers · Slot ${snapshot.pinned.slot}. This snapshot excludes unsettled requests.")
}

@Composable
private fun HedgeControls(inputs: HedgeInputs, change: (HedgeInputs) -> Unit) {
    Panel {
        Heading("SOL to cover")
        val options = listOf(25, 50, 75, 100)
        Segments(options.map { "$it%" }, options.indexOf(inputs.ratio)) { change(inputs.copy(ratio = options[it])) }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TextButton({ change(inputs.copy(ratio = inputs.ratio - 1)) },
                Modifier.semantics { contentDescription = "Decrease coverage by one percentage point" },
                enabled = inputs.ratio > 1) { Text("−1%") }
            Text("${inputs.ratio}%", Modifier.weight(1f).testTag("s19-ratio"),
                textAlign = TextAlign.Center, style = MaterialTheme.typography.titleLarge)
            TextButton({ change(inputs.copy(ratio = inputs.ratio + 1)) },
                Modifier.semantics { contentDescription = "Increase coverage by one percentage point" },
                enabled = inputs.ratio < 100) { Text("+1%") }
        }
        Note("Target leverage")
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TextButton({ change(inputs.copy(leverageSteps = inputs.leverageSteps - 1)) },
                Modifier.semantics { contentDescription = "Decrease target leverage by 0.5 times" },
                enabled = inputs.leverageSteps > 1) { Text("−0.5×") }
            Text("${inputs.leverage}×", Modifier.weight(1f).testTag("s19-target-leverage"),
                textAlign = TextAlign.Center, style = MaterialTheme.typography.titleLarge)
            TextButton({ change(inputs.copy(leverageSteps = inputs.leverageSteps + 1)) },
                Modifier.semantics { contentDescription = "Increase target leverage by 0.5 times" },
                enabled = inputs.leverageSteps < 6) { Text("+0.5×") }
        }
        Note("Collateral rounds up to the next 0.50 USDC. More leverage leaves less room for a price rise.")
    }
}

@Composable
private fun Scenario(snapshot: JupiterSnapshot, plan: JupiterPlan) {
    var move by remember { mutableStateOf(-20) }
    val moves = listOf(-50, -20, 20, 50)
    val post = snapshot.exposure - BigDecimal(plan.notional, 6)
    val shock = BigDecimal.valueOf(move.toLong(), 2)
    val stressed = BigDecimal(plan.reference, 6) * (BigDecimal.ONE + shock)
    Panel {
        Heading("If SOL moves")
        Segments(moves.map { if (it > 0) "+$it%" else "$it%" }, moves.indexOf(move)) { move = moves[it] }
        PortfolioLine("Current change", (snapshot.exposure * shock).money())
        PortfolioLine("After fill", (post * shock).money(), "s19-scenario")
        if (plan.liquidation.signum() > 0 && stressed >= BigDecimal(plan.liquidation, 6)) {
            Message("This move reaches the estimated liquidation price. The short could close before this outcome.")
        }
        Note("Illustration at the reference mark, before fees, financing, price gaps or liquidation.")
    }
}

@Composable
internal fun Terms(snapshot: JupiterSnapshot, plan: JupiterPlan) {
    val book = snapshot.book
    val contract = plan.contract
    val backing = book[contract.backing]
    val symbol = contract.market.symbol
    Panel(Modifier.testTag("s19-terms")) {
        Heading(plan.title)
        LargeAmount("${plan.notional.units()} USD", "s19-notional")
        PortfolioLine("Base size", "${plan.base.units(18)} $symbol")
        PortfolioLine("Reference", "${plan.reference.units()} USD")
        PortfolioLine(if (plan.buy) "Highest buy" else "Lowest sell", "${plan.limit.units()} USD", "s19-limit")
        PortfolioLine("Slippage limit", "${plan.slip} bps")
        if (plan.opening) {
            PortfolioLine("New collateral", "${plan.margin.units()} USDC", "s19-margin")
            PortfolioLine("Before-fee leverage", BigDecimal(plan.notional).divide(BigDecimal(plan.margin), 2,
                RoundingMode.HALF_EVEN).plain() + "×")
            PortfolioLine("Est. open fee", "${plan.fee.units()} USD")
            PortfolioLine("Est. liquidation", "${plan.liquidation.units()} USD")
            PortfolioLine("Current carry APR", "${plan.carryPct.units(9)}%")
            PortfolioLine("One year at this rate", plan.annualCarry.money())
            Note("Liquidation and borrow costs can change. The market minimum collateral is unknown.")
        } else {
            PortfolioLine("Collateral value", "${plan.margin.units()} USD")
            PortfolioLine("Accrued borrowing", "${plan.accrued.units()} USD")
            PortfolioLine("Est. close fee", "${plan.fee.units()} USD")
            PortfolioLine("Est. net at mark", "${plan.proceeds(plan.reference).units()} USD")
            PortfolioLine("Est. net at limit", "${plan.proceeds(plan.limit).units()} USD")
            Note("Request a full close in ${contract.backing.symbol}. The keeper uses the entire position at execution, even if it changes after review.")
        }
        if (backing.minInterest.signum() > 0) Note("Minimum interest of ${backing.minInterest} bps may apply after ${backing.grace} seconds.")
    }
}

@Composable
internal fun TradeEditor(
    snapshot: JupiterSnapshot, selected: JupContract?, inputs: HedgeInputs, slip: Int, now: Long,
    workflow: PositionWorkflow, nav: ShellNavigator, onInputs: (HedgeInputs) -> Unit, onSlip: (Int) -> Unit,
    refresh: () -> Unit, back: () -> Unit, onPreview: (JupiterPlan?) -> Unit,
) {
    val contract = selected ?: snapshot.solShort
    val source = snapshot.book.mark(contract.market)
    val stale = !source.fresh(now) || !snapshot.book.mark(contract.backing).fresh(now)
    val outcome = remember(snapshot, contract, inputs, slip) {
        runCatching {
            if (selected == null) snapshot.hedge(inputs, slip, snapshot.observedAt)
            else snapshot.close(selected, slip, snapshot.observedAt)
        }
    }
    val plan = outcome.getOrNull()
    if (selected == null) {
        Note("Vault ${snapshot.scope.vaultIndex} · ${snapshot.heldSol.plain()} native SOL · ${snapshot.usdc?.units() ?: "0"} USDC")
        HedgeControls(inputs, onInputs)
        val target = hedgeSize(snapshot.native, source, inputs)
        Panel {
            PortfolioLine("Target short", "${target.lots.plain()} SOL")
            PortfolioLine("Spot exposure", snapshot.spot.money())
            PortfolioLine("Existing SOL perps", snapshot.perps.money())
            PortfolioLine("Net after fill", (snapshot.exposure - BigDecimal(target.notional, 6)).money())
            Note("The ratio uses native SOL in this vault only. Size rounds to 0.01 SOL. Other venues are excluded.")
        }
    } else {
        Heading("Close position")
        Note("Jupiter · ${contract.market.symbol} ${if (contract.side == Side.V_long) "long" else "short"}")
        KeyText(contract.position, full = true)
    }
    Panel {
        Note("Maximum slippage")
        val choices = listOf(10, 50, 100)
        Segments(listOf("0.1%", "0.5%", "1%"), choices.indexOf(slip)) { onSlip(choices[it]) }
        Note(source.label(now))
    }
    if (plan != null) {
        Terms(snapshot, plan)
        if (plan.opening) Scenario(snapshot, plan)
    }
    val shortfall = plan?.opening == true && (snapshot.usdc ?: BigInteger.ZERO) < plan.margin
    when {
        stale -> {
            Message(MARK_STALE)
            if (!snapshot.mayPropose) PositionPermission(nav)
            else {
                Note("A fresh quote will use the same inputs. Check the new size and price before signing.")
                OsButton("Refresh and review", { onPreview(null) }, Modifier.testTag("s19-refresh-review"),
                    tone = ButtonTone.Pass, wide = true)
            }
            OsButton("Refresh only", refresh, wide = true)
        }
        plan == null -> Message(transferProblem(outcome.exceptionOrNull() as? Exception ?: IllegalArgumentException()))
        !snapshot.mayPropose -> PositionPermission(nav)
        shortfall -> Message(USDC_LIMIT)
        else -> ReviewAvailability(workflow, snapshot, plan, nav) { onPreview(plan) }
    }
    OsButton("Back to positions", back, Modifier.testTag("s19-back"), wide = true)
}

@Composable
private fun ReviewAvailability(
    workflow: PositionWorkflow, snapshot: JupiterSnapshot, plan: JupiterPlan, nav: ShellNavigator, preview: () -> Unit,
) {
    var checked by remember(snapshot, plan.contract) { mutableStateOf(false) }
    var conflict by remember(snapshot, plan.contract) { mutableStateOf<PositionConflict?>(null) }
    var error by remember(snapshot, plan.contract) { mutableStateOf<String?>(null) }
    LaunchedEffect(snapshot, plan.contract) {
        try { conflict = workflow.conflict(snapshot, plan.contract) }
        catch (failure: Exception) { error = transferProblem(failure) }
        checked = true
    }
    val previous = conflict
    val problem = error
    when {
        !checked -> Note("Checking pending requests and proposals…")
        problem != null -> Message(problem)
        previous != null -> {
            Message(previous.detail)
            previous.request?.let { KeyText(it, full = true) }
            previous.index?.let { number ->
                OsButton("View proposal #$number", {
                    nav.open(ProposalTarget(snapshot.scope.multisig, U64(number)).route)
                }, wide = true)
            }
        }
        else -> {
            Note("This checks account rent and fees with two providers. You’ll review before opening your wallet.")
            OsButton("Review proposal", preview, Modifier.testTag("s19-preview"), tone = ButtonTone.Pass, wide = true)
        }
    }
}
