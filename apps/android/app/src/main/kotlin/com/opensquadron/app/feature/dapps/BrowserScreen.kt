package com.opensquadron.app.feature.dapps

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.viewinterop.AndroidView
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.ImportedTransfer
import com.opensquadron.app.feature.send.ImportedTransferReview
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.feature.swap.SeparateSwap
import com.opensquadron.app.feature.swap.SwapScope
import com.opensquadron.app.feature.swap.SwapWorkflow
import com.opensquadron.app.feature.swap.WebsiteSwapReview
import com.opensquadron.app.feature.swap.swapBalances
import com.opensquadron.app.feature.swap.swapTable
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import opensquadron.chaincore.model.Address

@Composable
internal fun BrowserScreen(
    visit: BrowserVisit,
    session: SquadronSession,
    visible: Boolean,
    close: () -> Unit,
    openSwap: (SeparateSwap?) -> Unit,
    viewProposal: (ProposalReceipt) -> Unit,
) {
    val context = LocalContext.current
    val browser = remember(visit) { PrivateBrowser(visit) }
    DisposableEffect(browser) {
        browser.open(context)
        onDispose { browser.close() }
    }
    val web = browser.view
    val call = visit.pending
    val blocked = visit.blocked
    val receipt = visit.receipt
    LaunchedEffect(visible, receipt) {
        if (visible && receipt != null) {
            val recent = visit.outcome(receipt)
            if (recent != null) delay(visit.results.remaining(recent))
            visit.expire(receipt)
        }
    }
    LaunchedEffect(visible, web) {
        visit.visible = visible
        if (visible) web?.onResume() else web?.onPause()
    }
    BackHandler {
        if (call == null) {
            if (visit.back && blocked == null) browser.back() else close()
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        BrowserBar(visit, browser::back, browser::forward, browser::reload, close)
        if (visit.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (visible && receipt != null && visit.outcome(receipt) != null) {
            WebsiteOutcome(receipt) { viewProposal(receipt) }
        }
        visit.notice?.let { notice ->
            Row(Modifier.padding(horizontal = OsSpacing.lg), verticalAlignment = Alignment.CenterVertically) {
                Note(notice.description, Modifier.weight(1f))
                OsIconButton(Glyph.Close, "Dismiss notice", { visit.inform(null) })
            }
            if (notice in setOf(BrowserIssue.Swap, BrowserIssue.Lookup, BrowserIssue.Unsupported,
                    BrowserIssue.Wire, BrowserIssue.Signed)) {
                TextButton(onClick = { openSwap(null) }, modifier = Modifier.testTag("apps-fresh-swap")) {
                    Text("Disconnect and open Swap")
                }
            }
        }
        HorizontalDivider()
        when {
            blocked != null -> Page {
                Message(blocked.description)
                if (web != null && blocked != BrowserIssue.WebView) {
                    OsButton("Reload website", browser::reload, wide = true)
                }
                OsButton("Back to Apps", close, wide = true)
            }
            web != null -> AndroidView(factory = { web }, modifier = Modifier.fillMaxWidth().weight(1f))
        }
    }
    if (call != null) key(call) { NativeRequest(visit, session, call, openSwap, close) }
}

@Composable
internal fun WebsiteOutcome(receipt: ProposalReceipt, view: () -> Unit) {
    val kind = if (receipt.swap) "Swap" else "Send"
    Column(Modifier.padding(horizontal = OsSpacing.lg).testTag("apps-outcome")) {
        Text(if (receipt.confirmed) "Proposal #${receipt.index} created" else "$kind confirmation pending",
            style = MaterialTheme.typography.titleMedium)
        Note(if (receipt.confirmed) "The site may show an error. Creating a proposal doesn’t move funds."
            else "Confirmation is unknown. Check $kind before trying again.")
        TextButton(onClick = view, modifier = Modifier.testTag("apps-outcome-action")) {
            Text(if (receipt.confirmed) "View proposal" else "Check $kind")
        }
    }
}

/** Neither text nor controls supplied by the site can cover the host or native exit controls. */
@Composable
internal fun BrowserBar(
    visit: BrowserVisit,
    back: () -> Unit,
    forward: () -> Unit,
    reload: () -> Unit,
    close: () -> Unit,
) {
    val enabled = visit.pending == null && visit.blocked == null
    Surface(color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().padding(horizontal = OsSpacing.md)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    visit.site.host, Modifier.weight(1f).testTag("apps-host"),
                    style = MaterialTheme.typography.titleMedium,
                )
                OsIconButton(Glyph.Close, "End visit", close, enabled = visit.pending == null)
            }
            Note(if (visit.connected) "Connected · vault ${visit.vault.index}" else "Vault ${visit.vault.index} · disconnected")
            KeyText(visit.vault.address.value, Modifier.testTag("apps-browser-vault"), full = true)
            Row(verticalAlignment = Alignment.CenterVertically) {
                OsIconButton(Glyph.Back, "Previous page", back, enabled = enabled && visit.back)
                OsIconButton(Glyph.Right, "Next page", forward, enabled = enabled && visit.forward)
                IconButton(onClick = reload, enabled = enabled) {
                    Icon(Icons.Filled.Refresh, contentDescription = "Reload page")
                }
                Spacer(Modifier.weight(1f))
                if (visit.connected) {
                    TextButton(onClick = close, enabled = enabled, modifier = Modifier.testTag("apps-disconnect")) {
                        Text("Disconnect")
                    }
                } else Note("Private visit")
            }
        }
    }
}

/** Construct the native request inside the guarded decode step. A failed constructor
 * must dismiss the request, never escape from composition on page-supplied data. */
internal fun BrowserVisit.importedTransfer(call: SiteCall, transfer: BrowserTransfer): ImportedTransfer {
    val proposal = transfer.proposal
    return ImportedTransfer(
        multisig = vault.multisig,
        vaultIndex = vault.index,
        creator = Address(proposal.creator),
        recipient = Address(proposal.recipient),
        asset = proposal.asset,
        amountRaw = proposal.amountRaw,
        additional = proposal.additional,
        lookups = transfer.lookups,
        compactMessage = transfer.compactMessage,
        requestBytes = transfer.requestBytes,
        origin = site.host,
        isCurrent = { matches(call, transfer) },
    )
}

@Composable
private fun NativeRequest(
    visit: BrowserVisit,
    session: SquadronSession,
    call: SiteCall,
    openSwap: (SeparateSwap?) -> Unit,
    close: () -> Unit,
) {
    LaunchedEffect(call) {
        delay((call.expires - SystemClock.elapsedRealtime()).coerceAtLeast(1))
        visit.reject(call, BrowserIssue.Expired)
    }
    val action = call.action
    val cancel = { visit.reject(call, BrowserIssue.Denied) }
    var consenting by remember { mutableStateOf(false) }
    var handoff by remember(call) { mutableStateOf<ImportedTransfer?>(null) }
    if (consenting || action is BrowserRequest.Propose) {
        LaunchedEffect(call, consenting) {
            try {
                enforce(visit.valid(call), BrowserIssue.Session)
                val fresh = verifiedSquad(session)
                enforce(visit.vault.matches(fresh) && visit.valid(call), BrowserIssue.Session)
                if (action is BrowserRequest.Propose) {
                    val creator = visit.member ?: throw BrowserRefusal(BrowserIssue.Member)
                    enforce(fresh.members.singleOrNull { it.key == creator }?.initiate == true, BrowserIssue.Member)
                    val rpc = DualTransferRpc(session.endpoints)
                    var slot = fresh.slot
                    val packet = BrowserPacket.read(action.bytes, visit.vault.address, rpc, fresh.slot) { ids ->
                        try {
                            val verified = rpc.verified(ids, slot)
                            slot = verified.slot
                            ids.map { verified.swapTable(it) }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            throw BrowserRefusal(BrowserIssue.Lookup)
                        }
                    }
                    enforce(visit.valid(call), BrowserIssue.Session)
                    if (packet.isSwap) {
                        val scope = SwapScope(visit.vault.multisig, visit.vault.index, creator, session.endpoints)
                        val assets = swapBalances(scope)
                        enforce(assets.canPropose, BrowserIssue.Member)
                        val request = packet.swap(scope, assets.copy(slot = maxOf(assets.slot, slot)))
                        visit.offer(call, request)
                    } else {
                        val transfer = BrowserTransfer.parse(packet, visit.vault, creator, fresh) { addresses ->
                            val state = rpc.verified(addresses, maxOf(fresh.slot, packet.transferLookups?.slot ?: 0))
                            addresses.map { state[it] }
                        }
                        handoff = visit.importedTransfer(call, transfer)
                        visit.offer(call, transfer)
                    }
                } else visit.consent(call)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                val issue = (failure as? BrowserRefusal)?.issue ?: BrowserIssue.Verification
                visit.reject(call, issue)
            }
        }
    }

    val swap = visit.swap
    val transfer = visit.review
    val request = handoff
    val connect = action == BrowserRequest.Connect
    val title = if (connect) "Share vault address" else "Review site request"
    OsSheet(
        open = true, onClose = cancel, label = title, title = title,
        modifier = Modifier.testTag("apps-request"), dismissible = transfer == null && swap == null,
    ) {
        when {
            connect && !consenting -> ConsentPanel(visit, cancel) { consenting = true }
            visit.duplicate -> DuplicateRequest(close)
            swap != null -> {
                val app = LocalContext.current.applicationContext
                val workflow = remember(swap) {
                    SwapWorkflow.live(app, swap.order.scope) { expected ->
                        expected == swap.order.scope && visit.matches(call, swap) && session.stillSelected()
                    }
                }
                WebsiteSwapReview(visit.site.host, swap, workflow, cancel, {
                    if (visit.declineForSeparateSwap(call, swap)) openSwap(SeparateSwap(visit.site.host, swap))
                }) { result -> visit.submitted(call, swap, result) }
            }
            transfer != null && request != null -> {
                ImportedTransferReview(request, cancel) { index, pda, confirmed ->
                    visit.submitted(call, transfer, ProposalReceipt(index, pda, confirmed))
                }
            }
            else -> {
                Heading(visit.site.host)
                Note("Checking the vault and request on both RPCs…")
                LinearProgressIndicator(Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
internal fun DuplicateRequest(close: () -> Unit) {
    Heading("Check the last request")
    Note("This request matches one you just reviewed. Check its status in Apps before trying again.")
    OsButton("Back to Apps", close, Modifier.testTag("apps-repeat-close"), wide = true)
}

@Composable
internal fun ConsentPanel(visit: BrowserVisit, cancel: () -> Unit, confirm: () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Text(visit.site.host, style = MaterialTheme.typography.headlineSmall)
        Text("Connect vault ${visit.vault.index}?", style = MaterialTheme.typography.titleMedium)
        KeyText(visit.vault.address.value, full = true)
        Note("This site will see the public vault address and can look up its balances and activity.")
        Note("The site gets no member key or signature. Review each transfer or Jupiter swap here before proposing it. Approval and execution are separate.")
        OsButton("Connect vault", confirm, Modifier.testTag("apps-consent"), wide = true, tone = ButtonTone.Primary)
        OsButton("Decline", cancel, Modifier.testTag("apps-decline"), wide = true)
    }
}
