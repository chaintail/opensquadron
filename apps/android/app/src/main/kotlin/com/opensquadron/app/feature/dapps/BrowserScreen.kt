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
    viewProposal: (String) -> Unit,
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
        if (receipt != null) {
            Column(Modifier.padding(horizontal = OsSpacing.lg)) {
                Note(if (receipt.confirmed) "Proposal #${receipt.index} created. Execution is separate."
                    else "Proposal #${receipt.index} awaits confirmation. Check Send before retrying.")
                TextButton(onClick = { viewProposal(receipt.index) }) { Text("View proposal") }
            }
        }
        visit.notice?.let { notice ->
            Row(Modifier.padding(horizontal = OsSpacing.lg), verticalAlignment = Alignment.CenterVertically) {
                Note(notice.description, Modifier.weight(1f))
                OsIconButton(Glyph.Close, "Dismiss notice", { visit.inform(null) })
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
    if (call != null) key(call) { NativeRequest(visit, session, call) }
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
            Row(verticalAlignment = Alignment.CenterVertically) {
                OsIconButton(Glyph.Back, "Previous page", back, enabled = enabled && visit.back)
                OsIconButton(Glyph.Right, "Next page", forward, enabled = enabled && visit.forward)
                IconButton(onClick = reload, enabled = enabled) {
                    Icon(Icons.Filled.Refresh, contentDescription = "Reload page")
                }
                Spacer(Modifier.weight(1f))
                if (visit.connected) {
                    TextButton(onClick = close, enabled = enabled, modifier = Modifier.testTag("apps-disconnect")) {
                        Text("Disconnect vault ${visit.vault.index}")
                    }
                } else Note("Not connected")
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
        compactMessage = transfer.compactMessage,
        requestBytes = transfer.requestBytes,
        origin = site.host,
        isCurrent = { matches(call, transfer) },
    )
}

@Composable
private fun NativeRequest(visit: BrowserVisit, session: SquadronSession, call: SiteCall) {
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
                    val transfer = BrowserTransfer.parse(action.bytes, visit.vault, creator, fresh) { addresses ->
                        val state = DualTransferRpc(session.endpoints).verified(addresses, fresh.slot)
                        addresses.map { state[it] }
                    }
                    handoff = visit.importedTransfer(call, transfer)
                    visit.offer(call, transfer)
                } else visit.consent(call)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                val issue = (failure as? BrowserRefusal)?.issue ?: BrowserIssue.Verification
                visit.reject(call, issue)
            }
        }
    }

    val transfer = visit.review
    val request = handoff
    val connect = action == BrowserRequest.Connect
    val title = if (connect) "Share vault address" else "Review site request"
    OsSheet(
        open = true, onClose = cancel, label = title, title = title,
        modifier = Modifier.testTag("apps-request"), dismissible = transfer == null,
    ) {
        when {
            connect && !consenting -> ConsentPanel(visit, cancel) { consenting = true }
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
internal fun ConsentPanel(visit: BrowserVisit, cancel: () -> Unit, confirm: () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Text(visit.site.host, style = MaterialTheme.typography.headlineSmall)
        Text("Connect vault ${visit.vault.index}?", style = MaterialTheme.typography.titleMedium)
        KeyText(visit.vault.address.value, full = true)
        Note("This site will see the public vault address and can look up its balances and activity.")
        Note("The site gets no member key or signature. Transfers need a separate proposal review, approval and execution.")
        OsButton("Connect vault", confirm, Modifier.testTag("apps-consent"), wide = true, tone = ButtonTone.Primary)
        OsButton("Decline", cancel, Modifier.testTag("apps-decline"), wide = true)
    }
}
