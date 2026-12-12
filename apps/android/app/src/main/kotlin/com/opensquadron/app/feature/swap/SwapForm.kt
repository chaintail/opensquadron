package com.opensquadron.app.feature.swap

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.send.parseVaultIndex
import com.opensquadron.app.feature.send.spendable
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import java.math.BigDecimal
import java.math.BigInteger

internal data class SwapFields(
    val sell: String = "",
    val buy: String = "",
    val amount: String = "",
    val slippage: Int = 50,
    val venue: SwapVenue? = null,
) {
    fun withBalances(found: SwapBalances, index: Int): SwapFields {
        val choices = buyChoices(found.assets, index)
        val source = found.assets.find { it.mint == sell }
            ?: found.assets.firstOrNull { spendable(it).signum() > 0 } ?: found.assets.first()
        val options = choices.filter { it.spl != source.spl }
        val target = options.find { it.mint == buy }
            ?: options.firstOrNull { it.mint == (if (source.mint == "SOL") USDC else "SOL") }
            ?: options.first()
        return copy(sell = source.mint, buy = target.mint, amount = if (source.mint == sell) amount else "")
    }
}

internal fun tolerance(bps: Int) = BigDecimal.valueOf(bps.toLong(), 2).stripTrailingZeros().toPlainString() + "%"

/** Budget the temporary wrapped-SOL account plus a possible receiving account. The actual rent
 * is established separately in both simulations. */
internal fun quickAmount(sell: Holding, buy: Holding, percent: Int): String {
    require(percent in listOf(25, 50, 100))
    val rent = if (sell.mint != "SOL") BigInteger.ZERO else BigInteger(if (buy.raw == "0") "4078560" else "2039280")
    val maximum = (spendable(sell) - rent).max(BigInteger.ZERO)
    val fraction = BigInteger(sell.raw) * BigInteger.valueOf(percent.toLong()) / BigInteger.valueOf(100)
    return Fmt.rawToExact(fraction.min(maximum).toString(), sell.decimals)
}

@Composable
internal fun VaultButton(scope: SwapScope, select: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    TextButton(onClick = { open = true }, modifier = Modifier.testTag("s08-vault")) {
        Text("Vault ${scope.vaultIndex}", style = MaterialTheme.typography.titleMedium)
    }
    if (open) OsSheet(true, { open = false }, "Choose vault", heading = "Choose vault") {
        var input by remember { mutableStateOf(scope.vaultIndex.toString()) }
        val index = parseVaultIndex(input)
        OutlinedTextField(input, { input = it }, Modifier.fillMaxWidth().testTag("s08-index"), singleLine = true,
            label = { Text("Vault number · 0 to 255") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            isError = input.isNotEmpty() && index == null)
        if (index != null) KeyText(scope.copy(vaultIndex = index).vault, full = true)
        OsButton("Use vault", { index?.let { open = false; select(it) } }, tone = ButtonTone.Pass, wide = true,
            enabled = index != null)
    }
}

private enum class Picker { Sell, Buy, Slippage, Venue }

@Composable
internal fun SwapForm(
    scope: SwapScope,
    balances: SwapBalances,
    fields: SwapFields,
    select: (Int) -> Unit,
    refresh: () -> Unit,
    quote: () -> Unit,
    change: (SwapFields) -> Unit,
) {
    var sheet by remember { mutableStateOf<Picker?>(null) }
    val focus = LocalFocusManager.current
    val sell = balances.assets.single { it.mint == fields.sell }
    val choices = buyChoices(balances.assets, scope.vaultIndex).filter { it.spl != sell.spl }
    val buy = choices.single { it.mint == fields.buy }
    val canSwap = spendable(sell).signum() > 0
    fun pick(next: Picker?) { focus.clearFocus(); sheet = next }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically) {
        VaultButton(scope, select)
        TextButton(onClick = refresh, modifier = Modifier.testTag("s08-refresh")) { Text("Refresh balances") }
    }
    Panel {
        Note("Sell")
        NavRow(sell.unit, "Balance · ${sell.exact}", "s08-sell") { pick(Picker.Sell) }
        if (sell.mint != "SOL") KeyText(sell.mint, full = true)
        OutlinedTextField(fields.amount, { change(fields.copy(amount = it)) }, Modifier.fillMaxWidth().testTag("s08-amount"),
            label = { Text("Amount in ${sell.unit}") }, singleLine = true,
            textStyle = MaterialTheme.typography.headlineSmall.copy(fontFeatureSettings = "tnum"),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
            for (share in listOf(25, 50, 100)) {
                TextButton(onClick = { change(fields.copy(amount = quickAmount(sell, buy, share))) },
                    enabled = canSwap, modifier = Modifier.testTag("s08-quick-$share")) {
                    Text(if (share == 100) "Max" else "$share%")
                }
            }
        }
        if (sell.mint == "SOL") Note("Max leaves room for the vault reserve and token account rent.")
    }
    Panel {
        Note("Receive in the same vault")
        NavRow(buy.unit, if (buy.raw == "0") "Choose asset" else "Balance · ${buy.exact}", "s08-buy") {
            pick(Picker.Buy)
        }
        if (buy.mint != "SOL") KeyText(buy.mint, full = true)
        if (balances.assets.any { it.mint == buy.mint && spendable(it).signum() > 0 }) {
            TextButton(onClick = { change(fields.copy(sell = buy.mint, buy = sell.mint, amount = "")) }) {
                Text("Reverse pair")
            }
        }
    }
    Panel {
        NavRow("Slippage · ${tolerance(fields.slippage)}", null, "s08-slippage") { pick(Picker.Slippage) }
        NavRow(fields.venue?.label ?: "All supported venues", "Jupiter routing", "s08-venue") { pick(Picker.Venue) }
    }
    if (!canSwap) Note("Choose another asset or vault with funds available.")
    OsButton("Get quote", { focus.clearFocus(); quote() }, Modifier.testTag("s08-quote"), wide = true,
        tone = ButtonTone.Pass, enabled = canSwap && fields.amount.isNotBlank())
    if (!balances.canPropose) Note("Quote only. Connect a member with permission to propose.")
    if (balances.partial) Note("Some balances couldn’t be verified. Only supported vault accounts are shown.")
    Note("Jupiter receives the vault address, pair and amount. Quotes use classic SPL tokens or native SOL.")
    KeyText(scope.vault, full = true)
    when (val picker = sheet) {
        Picker.Sell, Picker.Buy -> {
            val selling = picker == Picker.Sell
            val heading = if (selling) "Sell from this vault" else "Receive in this vault"
            OsSheet(true, { pick(null) }, heading, heading = heading) {
                val items = if (selling) balances.assets else choices
                for (asset in items) {
                    NavRow(asset.unit, if (selling) asset.exact else asset.mint, "s08-option-${asset.mint}") {
                        val next = if (selling) fields.copy(sell = asset.mint, amount = "") else fields.copy(buy = asset.mint)
                        change(next.withBalances(balances, scope.vaultIndex))
                        pick(null)
                    }
                }
            }
        }
        Picker.Slippage -> OsSheet(true, { pick(null) }, "Slippage", heading = "Maximum slippage") {
            Note("A larger tolerance lowers the minimum this vault must receive.")
            for (limit in tolerances) {
                NavRow(tolerance(limit), if (limit == fields.slippage) "Selected" else null, "s08-limit-$limit") {
                    change(fields.copy(slippage = limit))
                    pick(null)
                }
            }
        }
        Picker.Venue -> OsSheet(true, { pick(null) }, "Venue", heading = "Route through") {
            NavRow("All supported venues", "Up to three steps", "s08-all") {
                change(fields.copy(venue = null))
                pick(null)
            }
            for (venue in SwapVenue.entries) {
                NavRow(venue.label, "Single pool", "s08-venue-${venue.name}") {
                    change(fields.copy(venue = venue))
                    pick(null)
                }
            }
        }
        null -> Unit
    }
}
