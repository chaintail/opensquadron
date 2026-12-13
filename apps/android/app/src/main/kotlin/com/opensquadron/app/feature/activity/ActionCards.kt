package com.opensquadron.app.feature.activity

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.KeyText
import kotlinx.serialization.json.JsonObject

/** Render only the same public terms that go into the file. */
@Composable
internal fun OrderedActionCard(action: JsonObject) {
    val index = requireNotNull(action.field("position"))
    val kind = requireNotNull(action.field("kind"))
    val venue = action.field("venue")?.replaceFirstChar { it.uppercase() }
    val title = when (kind) {
        "perp.open", "perp.close" -> listOfNotNull(
            (if (kind == "perp.open") "Open" else "Close") + " " + action.field("side"),
            action.field("market") ?: "Market unavailable", venue,
        ).joinToString(" · ")
        "perp.collateral" -> if (action.field("direction") == "deposit") "Deposit collateral" else "Withdraw collateral"
        "perp.account" -> if (action.field("operation") == "create") "Create $venue account" else "Close $venue account"
        "transfer" -> "Transfer"
        "swap" -> "Swap"
        "token.account.create" -> "Create token account"
        "account.create" -> "Create account"
        "compute.budget" -> "Compute budget"
        "memo" -> "Memo · Text omitted"
        "config", "token.authority", "system.takeover" -> operationName(action.field("operation"))
        else -> "Unrecognized instruction"
    }
    Panel(Modifier.testTag("s15-action-$index")) {
        Text("$index. $title", Modifier.testTag("s15-heading-$index"), style = MaterialTheme.typography.titleMedium)
        when (kind) {
            "perp.open", "perp.close" -> {
                val usd = action.field("notional_usd")
                val base = action.field("size_base")
                if (usd != null) Text("$usd USD notional", Modifier.testTag("s15-notional-$index"))
                if (base != null) Text("$base base units")
                if (base == null && usd == null) Note("Position size unspecified")
                val collateral = action["collateral"] as? JsonObject
                if (collateral != null) Terms("Collateral", collateral, "s15-collateral-$index")
                else Note("No collateral amount specified on this order")
                val settle = if (action.field("settle") == "keeper") "Keeper request" else "Synchronous order"
                Note("Price limit ${action.field("limit_price") ?: "unavailable"} · $settle")
                ActionAddress("Account", action.field("account"))
                (action["counterparty"] as? JsonObject)?.let {
                    ActionAddress("Other side · ${it.field("side")}", it.field("account"))
                }
            }
            "perp.collateral" -> {
                Terms(requireNotNull(venue), action.getValue("quantity") as JsonObject, "s15-funding-$index")
                if (action.field("stage") == "deposit") Note("Includes conversion and deposit of the same funds.")
                ActionAddress("Account", action.field("account"))
            }
            "perp.account" -> {
                ActionAddress("Account", action.field("account"))
                action.field("rent_recipient")?.let { ActionAddress("Rent recipient", it) }
            }
            "transfer" -> {
                val quantity = action.getValue("quantity") as JsonObject
                Terms("Amount", quantity, "s15-transfer-$index")
                ActionAddress("From", action.field("from"))
                ActionAddress(if (quantity.field("mint") == "SOL") "Destination address" else "Destination token account",
                    action.field("to"))
            }
            "swap" -> {
                Terms("Input", action.getValue("input") as JsonObject, "s15-input-$index")
                Terms("Minimum output", action.getValue("minimum_output") as JsonObject, "s15-minimum-$index")
                action.field("route")?.let { Note("Route · $it") }
            }
            "token.authority", "system.takeover" -> {
                ActionAddress("Account", action.field("account"))
                action.field("to")?.let { ActionAddress("To", it) }
            }
            "config" -> Note("See the proposal for the recorded terms.")
            "unknown" -> {
                Note("The effects are unknown.")
                ActionAddress("Program", action.field("program"))
            }
            else -> Unit
        }
    }
}

@Composable
private fun Terms(label: String, quantity: JsonObject, tag: String) {
    val amount = quantity.field("amount")
    val asset = quantity.field("asset")
    val decimals = quantity.field("decimals")
    Text(if (amount == null) "$label unavailable" else "$label · $amount ${asset ?: "units"}", Modifier.testTag(tag))
    if (quantity.field("raw_amount") == null) Note("Precision unverified")
    val mint = quantity.field("mint")
    if (mint != "SOL") ActionAddress(if (decimals == null) "Mint" else "Mint · $decimals decimals", mint)
}

@Composable
private fun ActionAddress(label: String, key: String?) {
    if (key == null) Note("$label unavailable")
    else {
        Note(label)
        KeyText(key, full = true)
    }
}

private fun operationName(op: String?): String = when (op) {
    "addMember" -> "Add member"
    "removeMember" -> "Remove member"
    "changeThreshold" -> "Change threshold"
    "setTimeLock" -> "Set time lock"
    "setRentCollector" -> "Change rent collector"
    "addSpendingLimit" -> "Add spending limit"
    "removeSpendingLimit" -> "Remove spending limit"
    "approve" -> "Approve delegate"
    "setAuthority" -> "Change authority"
    "closeAccount" -> "Close account"
    "assign" -> "Assign account"
    "allocate" -> "Allocate account space"
    else -> "Account change"
}
