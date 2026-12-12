package com.opensquadron.app.panel.venue

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.proposals.unit
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel as Card
import com.opensquadron.app.shell.DetailPanel
import com.opensquadron.app.ui.kit.KeyText
import opensquadron.chaincore.model.*

/** A price limit is known from the instruction. A later keeper fill is a separate event. */
object VenuePanel : DetailPanel<DetailPanelInput> {
    override val id = "venue"

    @Composable
    override fun Content(input: DetailPanelInput) {
        input.proposal.actions.forEach { action ->
            when (action) {
                is DecodedActionPerpOpen -> Position(
                    "Open", action.venue, action.market, action.side, action.sizeBase, action.sizeUsd,
                    action.collateral?.amount, action.collateral?.asset, action.limitPrice, action.settle, action.account,
                )
                is DecodedActionPerpClose -> Position(
                    "Close", action.venue, action.market, action.side, action.sizeBase, action.sizeUsd,
                    action.collateral?.amount, action.collateral?.asset, action.limitPrice, action.settle, action.account,
                )
                is DecodedActionPerpCollateral -> Card {
                    Heading(action.venue.label())
                    val verb = if (action.direction == DecodedActionPerpCollateralDirection.V_deposit) "Deposit" else "Withdraw"
                    Text("$verb ${action.amount.value} ${action.asset.unit()} collateral")
                    KeyText(action.account.value)
                }
                is DecodedActionPerpAccount -> Card {
                    Heading(action.venue.label())
                    Text(if (action.op == DecodedActionPerpAccountOp.V_create) "Create trading account" else "Close trading account")
                    KeyText(action.account.value)
                    action.rentRecipient?.let { Note("Rent recipient"); KeyText(it.value) }
                }
                else -> Unit
            }
        }
    }
}

private fun VenueId.label() = when (this) {
    VenueId.V_jupiter -> "Jupiter Perps"
    VenueId.V_percolator -> "Percolator"
    VenueId.V_phoenix -> "Phoenix"
}

@Composable
private fun Position(
    verb: String, venue: VenueId, market: String, side: Side,
    base: Exact?, usd: Exact?, collateral: Exact?, asset: AssetRef?,
    limit: Exact, settlement: SettleMode, account: Address,
) {
    Card(Modifier.testTag("venue-position")) {
        Heading(venue.label())
        val direction = if (side == Side.V_long) "long" else "short"
        Text("$verb $direction · $market", style = MaterialTheme.typography.titleMedium)
        if (base != null) Text("Size · ${base.value} ${market.substringBefore('-')}")
        if (usd != null) Text("Notional · ${SignRules.exactFigure(usd.value, 2)} USD")
        if (asset != null && collateral != null) Text("Collateral · ${collateral.value} ${asset.unit()}")
        Text("Limit price · ${SignRules.exactFigure(limit.value, 2)} USD")
        if (settlement == SettleMode.V_keeper) Note("A keeper may fill or refund this request after execution.")
        Note("Trading account")
        KeyText(account.value)
    }
}
