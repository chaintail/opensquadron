package com.opensquadron.app.feature.swap

import android.os.SystemClock
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.send.sol
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import kotlinx.coroutines.delay
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64

@Composable
private fun line(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Note(label, Modifier.weight(1f))
        Text(value, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"))
    }
}

@Composable
private fun quoteRemaining(quote: SwapQuote): Long {
    var elapsed by remember(quote) { mutableStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(quote) {
        while (quote.fresh(elapsed)) {
            delay(500L)
            elapsed = SystemClock.elapsedRealtime()
        }
    }
    return if (!quote.fresh(elapsed)) 0 else (QUOTE_MS - (elapsed - quote.requestedAt) + 999) / 1000
}

@Composable
private fun QuoteValues(quote: SwapQuote, reference: ReferencePair?, seconds: Long) {
    val order = quote.order
    val now = System.currentTimeMillis()
    val estimate = reference?.estimate(order, now)
    val output = BigDecimal(BigInteger(quote.outRaw), order.buy.decimals)
    Panel(Modifier.testTag("s08-terms")) {
        Note("Sell ${order.sell.exact(order.amount)} from vault ${order.scope.vaultIndex}")
        Text(order.buy.exact(quote.outRaw), style = MaterialTheme.typography.headlineMedium.copy(fontFeatureSettings = "tnum"))
        Note("Estimated output · Jupiter")
        Text("Minimum ${order.buy.exact(quote.minimum)}", Modifier.testTag("s08-minimum"),
            style = MaterialTheme.typography.titleMedium)
        line("Slippage", tolerance(order.slippage))
        line("1 ${order.sell.unit}", "${quote.rate} ${order.buy.unit}")
        line("Route", quote.path)
        val impact = quote.impact?.setScale(2, RoundingMode.UP)?.stripTrailingZeros()?.toPlainString()
        line("Price impact", impact?.let { "$it%" } ?: "Unavailable")
        line("Market estimate", estimate?.let { it.stripTrailingZeros().toPlainString() + " " + order.buy.unit }
            ?: "Unavailable")
        if (reference != null && estimate != null) {
            Note("${reference.source} · ${Fmt.clock(reference.at, now)}")
            if (output < estimate * BigDecimal("0.95")) {
                Message("This quote is more than 5% below the market estimate. Compare another venue.")
            }
        }
        if (quote.impact?.let { it >= BigDecimal("1") } == true) {
            ToneTag(TagTone.Review, "High price impact")
        }
        Note("No platform fee. Pool fees are included in the quote. Jupiter doesn’t itemize them or show pool depth.")
        if (seconds > 0) Note("Refresh in $seconds seconds", Modifier.testTag("s08-seconds"))
        else Message("This quote expired. Get a new quote to continue.")
    }
}

@Composable
internal fun QuotePage(
    quote: SwapQuote,
    reference: ReferencePair?,
    canPropose: Boolean,
    nav: ShellNavigator,
    edit: () -> Unit,
    refresh: () -> Unit,
    preview: () -> Unit,
) {
    val seconds = quoteRemaining(quote)
    QuoteValues(quote, reference, seconds)
    if (canPropose && seconds > 0) {
        OsButton("Review proposal", preview, Modifier.testTag("s08-preview"), wide = true, tone = ButtonTone.Pass)
        Note("Review checks both providers and simulates the swap. It won’t open your wallet.")
    } else if (!canPropose) {
        Note(SWAP_PERMISSION)
        OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
    }
    OsButton("Refresh quote", refresh, wide = true)
    OsButton("Edit swap", edit, wide = true)
}

@Composable
internal fun SwapReviewPage(
    review: SwapReview,
    reference: ReferencePair?,
    edit: () -> Unit,
    refresh: () -> Unit,
    fromSite: Boolean = false,
    submit: () -> Unit,
) {
    val quote = review.quote
    val order = quote.order
    val p = review.proposal
    val seconds = quoteRemaining(quote)
    Heading("Review proposal #${p.index}")
    QuoteValues(quote, reference, seconds)
    Panel {
        Heading("Vault ${p.vaultIndex}")
        KeyText(order.scope.vault, full = true)
        if (order.sell.mint != "SOL") {
            Note("Sell mint · ${order.sell.unit}")
            KeyText(order.sell.mint, full = true)
        }
        if (order.buy.mint != "SOL") {
            Note("Receive mint · ${order.buy.unit}")
            KeyText(order.buy.mint, full = true)
        }
        if (order.native) Note("The swap opens a temporary wrapped SOL account and returns its rent to this vault.")
        if (review.cost.tokenRent.signum() > 0) line("Account rent on execution", sol(review.cost.tokenRent))
        ToneTag(TagTone.Pass, "Both simulations passed")
        Note("Two providers verified the accounts at slot ${review.state.pinned.slot}.")
    }
    Panel {
        Heading("Wallet cost now")
        Text(sol(review.cost.walletCost), style = MaterialTheme.typography.titleLarge)
        line("Network fee", sol(review.cost.fee))
        line("Proposal rent", sol(review.cost.proposalRent))
        Note("The proposal accounts hold rent until closed. Execution has its own network fee.")
        Note("Signing wallet · Solana mainnet")
        KeyText(p.creator, full = true)
    }
    var details by remember(review) { mutableStateOf(false) }
    TextButton(onClick = { details = !details }, modifier = Modifier.testTag("s08-details")) {
        Text(if (details) "Hide transaction details" else "Show transaction details")
    }
    if (details) Panel {
        Note("Squadron")
        KeyText(p.multisig, full = true)
        Note("Proposal account")
        KeyText(p.proposalAddress, full = true)
        Note("Source token account")
        KeyText(order.source, full = true)
        Note("Destination token account")
        KeyText(order.destination, full = true)
        for (leg in quote.legs) {
            Note("${leg.venue.label} pool")
            KeyText(leg.pool, full = true)
        }
        for (table in quote.tables) {
            Note("Verified lookup table")
            KeyText(table, full = true)
        }
        line("Raw input", order.amount)
        line("Raw minimum", quote.minimum)
        Note("Vault message SHA-256")
        KeyText(p.digest, full = true)
        Note("Last valid block height · ${review.block.expires}")
    }
    val count = review.state.roster.threshold
    val votes = if (count == 1) "one approval" else "$count approvals"
    val wait = review.state.roster.timeLock.takeIf { it > 0 }?.let { " and a $it-second time lock" }.orEmpty()
    Note("Signing creates the proposal. Voting and execution are separate. It needs $votes$wait.")
    Note("Rates can change while members vote. Execution can fail if the minimum is no longer available.")
    if (seconds > 0) {
        HoldToConfirm(HoldVerb.Propose, "swap ${order.sell.exact(order.amount)} for ${order.buy.unit}", submit,
            Modifier.fillMaxWidth().testTag("s08-create"))
        Note("$seconds seconds left to sign this quote.")
    } else Message(STALE_ROUTE)
    OsButton(if (fromSite) "Recheck site request" else "Refresh quote", refresh, wide = true)
    OsButton(if (fromSite) "Decline request" else "Edit swap", edit, wide = true)
}

@Composable
internal fun SwapOutcome(
    result: SwapResult,
    nav: ShellNavigator,
    owns: (PendingSwap) -> Boolean,
    refresh: () -> Unit,
    check: (PendingSwap) -> Unit,
) {
    val attempt = when (result) {
        is SwapResult.Stopped -> {
            Message(result.detail)
            OsButton("Refresh balances", refresh, wide = true)
            return
        }
        is SwapResult.Pending -> {
            val item = result.attempt
            Heading("Checking proposal #${item.proposal.index}")
            if (owns(item)) {
                Note("Confirmation is uncertain. Checking status won’t send another transaction.")
                OsButton("Check status", { check(item) }, Modifier.testTag("s08-status"), wide = true,
                    tone = ButtonTone.Pass)
            } else {
                Note(WRONG_WALLET)
                OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
            }
            item
        }
        is SwapResult.Created -> {
            val p = result.attempt.proposal
            Heading(if (result.confirmedSignature) "Proposal #${p.index} created" else "Matching proposal #${p.index} found")
            Note("Verified at slot ${result.slot}. Open the proposal to review votes and execution status.")
            val route = AppLinks.resolveRoute(AppLink.Proposal(Address(p.multisig), U64(p.index)), ShellRegistry.features)
            if (route != null) OsButton("View proposal", { nav.open(route) }, tone = ButtonTone.Pass, wide = true)
            OsButton("Done", { nav.back() }, wide = true)
            result.attempt
        }
    }
    Panel {
        Note("Vault ${attempt.proposal.vaultIndex} · Signing wallet")
        KeyText(attempt.proposal.creator, full = true)
        Note("Proposal account")
        KeyText(attempt.proposal.proposalAddress, full = true)
        attempt.signature?.let {
            Note(if (result is SwapResult.Created && result.confirmedSignature) "Confirmed signature" else "Wallet signature")
            KeyText(it.value, full = true)
        }
        Note("Vault message SHA-256")
        KeyText(attempt.proposal.digest, full = true)
    }
}
