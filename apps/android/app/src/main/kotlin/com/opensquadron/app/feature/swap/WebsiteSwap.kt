package com.opensquadron.app.feature.swap

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.transferProblem
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.launch

/** The separate editor has no request, website callback, message, signature or old approval. */
internal class SeparateSwap(val host: String, request: ImportedSwap) {
    val scope = request.order.scope
    private val fields = request.fields
    val terms = request.terms()
    val route = request.path + " · " + tolerance(request.order.slippage) + " slippage"
    val mints = listOf(request.order.sell.mint, request.order.buy.mint).filter { it != "SOL" }
    fun initial(current: SwapScope): SwapFields? = fields.takeIf { current == scope }
}

private fun ImportedSwap.terms() =
    "${order.sell.exact(order.amount)} → ${order.buy.exact(out)} · minimum ${order.buy.exact(minimum)}"

@Composable
internal fun SeparateSwapNote(draft: SeparateSwap) {
    Panel(Modifier.testTag("apps-new-swap")) {
        Heading("New swap")
        Note("Disconnected from ${draft.host}. Its request was declined. This proposal is separate and editable.")
        Text("Website terms · vault ${draft.scope.vaultIndex}", style = MaterialTheme.typography.labelLarge)
        Text(draft.terms, style = MaterialTheme.typography.titleMedium)
        Note(draft.route)
        for (mint in draft.mints) KeyText(mint, full = true)
    }
}

@Composable
private fun WebsiteDetails(request: ImportedSwap) {
    var expanded by remember(request) { mutableStateOf(false) }
    val keys = remember(request) { request.websiteKeys }
    TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("apps-site-keys")) {
        Text(if (expanded) "Hide swap accounts" else "Show ${keys.size} swap accounts")
    }
    if (expanded) Panel {
        Note("Website packet fingerprint")
        KeyText(request.requestId, full = true)
        for (key in keys) {
            Note(when {
                key.isSigner -> "Vault · writable signer"
                key.isWritable -> "Writable"
                else -> "Read only"
            })
            KeyText(key.pubkey, full = true)
        }
    }
}

/** Used inside a scrollable native sheet. Only the explicit review action contacts Jupiter. */
@Composable
internal fun WebsiteSwapReview(
    host: String,
    request: ImportedSwap,
    workflow: SwapWorkflow,
    decline: () -> Unit,
    separate: () -> Unit,
    submitted: (SwapResult) -> Unit,
) {
    val jobs = rememberCoroutineScope()
    var review by remember(request) { mutableStateOf<SwapReview?>(null) }
    var busy by remember(request) { mutableStateOf<String?>(null) }
    var problem by remember(request) { mutableStateOf(if (request.separateOnly) SITE_BUDGET else null) }
    fun run(label: String, action: suspend () -> Unit) {
        if (busy != null) return
        busy = label
        problem = null
        review = null
        jobs.launch {
            try {
                action()
            } catch (failure: Exception) {
                problem = transferProblem(failure)
            } finally {
                busy = null
            }
        }
    }
    fun check() = run("Verifying route, reserves, fees and simulated balances…") {
        ensureTransfer(workflow.pending() == null, SWAP_PENDING)
        review = request.preview(workflow)
    }

    val order = request.order
    val wait = busy
    val ready = review
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Heading(host)
        Note("Website request · vault ${order.scope.vaultIndex} · Solana mainnet")
        when {
            wait != null -> {
                Text(wait, style = MaterialTheme.typography.titleMedium)
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("Only a proposal reference can be shared with this site.")
            }
            ready != null -> {
                Note("The current build matches the website’s swap accounts. Your wallet signs a proposal only.")
                WebsiteDetails(request)
                SwapReviewPage(ready, null, decline, ::check, fromSite = true) {
                    run("Checking the reviewed proposal…") {
                        ensureTransfer(request.matches(ready), CHANGED)
                        val result = workflow.submit(ready) { busy = it }
                        if (result is SwapResult.Stopped) problem = result.detail
                        else submitted(result)
                    }
                }
            }
            else -> {
                Panel {
                    Heading("Requested swap")
                    Text(request.terms(), style = MaterialTheme.typography.titleLarge)
                    Note("${request.path} · ${tolerance(order.slippage)} slippage")
                    Note("Vault ${order.scope.vaultIndex}")
                    KeyText(order.scope.vault, full = true)
                    for (asset in listOf(order.sell, order.buy)) if (asset.mint != "SOL") {
                        Note("${asset.unit} mint")
                        KeyText(asset.mint, full = true)
                    }
                }
                WebsiteDetails(request)
                problem?.let { Message(it) }
                val pending = problem == SWAP_PENDING
                if (!request.separateOnly && !pending) {
                    Note("Checking sends the vault, pair and amount to Jupiter. Your wallet stays closed.")
                    OsButton("Check site swap", ::check, Modifier.testTag("apps-check-swap"),
                        wide = true, tone = ButtonTone.Primary)
                }
                Note("Opening Swap declines this request and disconnects the site.")
                OsButton(if (pending) "Check pending swap" else "Start a separate swap", separate,
                    Modifier.testTag("apps-separate"), wide = true)
                OsButton("Decline request", decline, Modifier.testTag("apps-swap-decline"), wide = true)
            }
        }
    }
}
