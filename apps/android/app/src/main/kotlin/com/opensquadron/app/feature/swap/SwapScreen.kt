package com.opensquadron.app.feature.swap

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.data.api.MarketRepository
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.members.CONFIG_PENDING
import com.opensquadron.app.feature.members.MembersFeature
import com.opensquadron.app.feature.members.SEND_PENDING
import com.opensquadron.app.feature.send.SendFeature
import com.opensquadron.app.feature.send.parseAmount
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.routeTo
import com.opensquadron.app.ui.kit.OsButton
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun SwapScreen(
    scope: SwapScope,
    workflow: SwapWorkflow,
    market: MarketRepository,
    nav: ShellNavigator,
    selectVault: (Int) -> Unit,
    separate: SeparateSwap? = null,
    load: suspend () -> SwapBalances,
) {
    val jobs = rememberCoroutineScope()
    var balances by remember { mutableStateOf<SwapBalances?>(null) }
    var fields by remember { mutableStateOf(separate?.initial(scope) ?: SwapFields()) }
    var quote by remember { mutableStateOf<SwapQuote?>(null) }
    var reference by remember { mutableStateOf<ReferencePair?>(null) }
    var review by remember { mutableStateOf<SwapReview?>(null) }
    var result by remember { mutableStateOf<SwapResult?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableStateOf(0) }

    fun reset() {
        quote = null
        reference = null
        review = null
        result = null
        error = null
    }
    suspend fun recover(failure: Exception) {
        val detail = transferProblem(failure)
        review = null
        quote = null
        error = detail
        try {
            workflow.pending()?.let { result = SwapResult.Pending(it) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (problem: Exception) {
            balances = null
            error = transferProblem(problem)
        }
    }
    fun run(label: String, action: suspend () -> Unit) {
        if (busy != null) return
        busy = label
        error = null
        jobs.launch {
            try {
                action()
            } catch (failure: Exception) {
                recover(failure)
            } finally {
                busy = null
            }
        }
    }
    fun refresh() {
        reset()
        balances = null
        reload++
    }

    LaunchedEffect(reload) {
        busy = "Checking vault ${scope.vaultIndex}…"
        try {
            val pending = workflow.pending()
            if (pending == null) {
                val found = load()
                val refreshed = fields.withBalances(found, scope.vaultIndex)
                fields = if (separate != null && fields.sell.isNotEmpty() &&
                    (refreshed.buy != fields.buy || refreshed.sell != fields.sell)) {
                    error = "The website’s pair isn’t available in this vault. Choose assets and enter an amount."
                    refreshed.copy(amount = "")
                } else refreshed
                balances = found
            } else {
                result = if (workflow.owns(pending)) workflow.reconcile(pending) else SwapResult.Pending(pending)
            }
        } catch (failure: Exception) {
            recover(failure)
        } finally {
            busy = null
        }
    }

    val pending = (result as? SwapResult.Pending)?.attempt
    LaunchedEffect(pending, reload) {
        if (pending == null || !workflow.owns(pending)) return@LaunchedEffect
        repeat(3) {
            delay(3_000L)
            if (busy != null || error != null || result !is SwapResult.Pending) return@LaunchedEffect
            try {
                result = workflow.reconcile(pending)
            } catch (failure: Exception) {
                recover(failure)
            }
        }
    }
    val available = balances
    val offer = quote
    val ready = review
    val outcome = result
    val wait = busy
    fun getQuote() = run("Getting a Jupiter quote…") {
        val assets = requireNotNull(available)
        val sell = assets.assets.single { it.mint == fields.sell }
        val buy = buyChoices(assets.assets, scope.vaultIndex).single { it.mint == fields.buy }
        val order = SwapOrder(scope, sell, buy, parseAmount(fields.amount, sell), fields.slippage, fields.venue)
        reset()
        coroutineScope {
            val prices = async { market.reference(order) }
            val next = workflow.quote(order)
            reference = prices.await()
            quote = next
        }
    }
    val stage = when {
        wait != null -> "busy"
        outcome != null -> "result"
        ready != null -> "review"
        offer != null -> "quote"
        else -> "form"
    }
    key(stage) {
        Page {
            if (separate != null && wait == null && outcome == null) SeparateSwapNote(separate)
            error?.let { detail ->
                Message(detail, modifier = Modifier.testTag("s08-stop"))
                when (detail) {
                    CONFIG_PENDING -> OsButton("Check settings proposal", { nav.open(MembersFeature.route) }, wide = true)
                    SEND_PENDING -> OsButton("Check transfer", {
                        nav.open(SendFeature.routeTo("multisig" to scope.multisig.value, "vault" to scope.vaultIndex.toString()))
                    }, wide = true)
                    STOP -> OsButton("Check providers", { nav.open(SettingsFeature.route) }, wide = true)
                    SWAP_PERMISSION, WRONG_WALLET -> OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
                    else -> Unit
                }
            }
            when {
                wait != null -> Panel {
                    Text(wait, style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("s08-progress"))
                    Note("Vault ${scope.vaultIndex} · Solana mainnet")
                }
                outcome != null -> SwapOutcome(outcome, nav, workflow::owns, ::refresh) {
                    run("Checking confirmation…") { result = workflow.reconcile(it) }
                }
                ready != null -> SwapReviewPage(ready, reference, ::reset, ::getQuote) {
                    run("Checking the route, accounts and fees…") {
                        result = workflow.submit(ready) { busy = it }
                        review = null
                        quote = null
                    }
                }
                offer != null && available != null -> QuotePage(offer, reference, available.canPropose,
                    nav, ::reset, ::getQuote) {
                    run("Simulating the swap and proposal…") { review = workflow.preview(offer, available.slot) }
                }
                available != null -> SwapForm(scope, available, fields, selectVault, ::refresh, ::getQuote) {
                    fields = it
                    error = null
                }
                error != null -> {
                    OsButton("Try again", ::refresh, wide = true)
                    VaultButton(scope, selectVault)
                }
                else -> Note("Checking balances…")
            }
        }
    }
}
