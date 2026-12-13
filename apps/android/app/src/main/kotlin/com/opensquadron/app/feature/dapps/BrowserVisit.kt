package com.opensquadron.app.feature.dapps

import android.os.SystemClock
import androidx.compose.runtime.*
import com.opensquadron.app.feature.swap.ImportedSwap
import com.opensquadron.app.feature.swap.SwapReceipt
import com.opensquadron.app.feature.swap.SwapResult
import java.util.UUID
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferProposal

/** A native request is tied to one committed document. The reply handler belongs to that
 * document alone. It is cleared before calling back to prevent reentrant reuse. */
internal class SiteCall(
    val document: Long,
    val action: BrowserRequest,
    val expires: Long,
    val reply: (String) -> Unit,
)

internal class BrowserVisit(
    val site: BrowserAddress,
    val vault: BrowserVault,
    val member: Address?,
    private val current: () -> Boolean,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    internal val results: RecentResults = RecentResults(clock),
) {
    var loading by mutableStateOf(true)
        private set
    var committed by mutableStateOf(false)
        private set
    var connected by mutableStateOf(false)
        private set
    var blocked by mutableStateOf<BrowserIssue?>(null)
        private set
    var notice by mutableStateOf<BrowserIssue?>(null)
        private set
    var pending by mutableStateOf<SiteCall?>(null)
        private set
    var review by mutableStateOf<BrowserTransfer?>(null)
        private set
    var swap by mutableStateOf<ImportedSwap?>(null)
        private set
    var receipt by mutableStateOf<ProposalReceipt?>(null)
        private set
    var duplicate by mutableStateOf(false)
        private set
    private var displayed: RecentResult? = null

    fun outcome(value: ProposalReceipt): RecentResult? =
        displayed?.takeIf { receipt === value && results.visible() === it && active && current() }

    fun expire(value: ProposalReceipt) {
        if (receipt === value && outcome(value) == null) clearReceipt()
    }

    private fun clearReceipt() {
        receipt = null
        displayed = null
    }

    var back by mutableStateOf(false)
    var forward by mutableStateOf(false)
    var visible = false

    private var document = 0L
    private var documentUrl: String? = null
    private var active = true
    private var grant: String? = null
    private var refused = false
    private val seenPackets = mutableSetOf<String>()
    private val seenIntents = mutableSetOf<String>()

    private fun revoke() {
        document++
        committed = false
        documentUrl = null
        connected = false
        grant = null
        clearReceipt()
        finish(SiteReply.issue(BrowserIssue.Session))
    }

    fun start(url: String?) {
        if (!active) return
        revoke()
        loading = true
        notice = null
        blocked = if (BrowserAddress.parse(url)?.origin == site.origin) null else BrowserIssue.Navigation
    }

    fun commit(viewUrl: String?, frameUrl: String?) {
        if (!active || blocked != null) return
        val page = BrowserAddress.parse(viewUrl)
        val frame = BrowserAddress.parse(frameUrl)
        if (page?.origin != site.origin || frame?.origin != site.origin) {
            fail(BrowserIssue.Navigation)
            return
        }
        if (!current()) {
            fail(BrowserIssue.Session)
            return
        }
        if (page.url != frame.url) return
        if (committed && documentUrl != page.url) revoke()
        documentUrl = page.url
        committed = true
        loading = false
    }

    fun historyChanged(url: String?): Boolean {
        if (!committed || documentUrl == BrowserAddress.parse(url)?.url) return false
        // Same-document history changes can leave the JS wallet alive. Invalidate the old
        // capability and ask the wallet to clear its in-memory account as well.
        revoke()
        commit(url, url)
        return true
    }

    fun fail(issue: BrowserIssue) {
        revoke()
        blocked = issue
        loading = false
    }

    fun inform(issue: BrowserIssue?) { notice = issue }

    fun close() {
        active = false
        visible = false
        revoke()
    }

    fun valid(call: SiteCall): Boolean =
        active && committed && blocked == null && pending === call &&
            call.document == document && clock() < call.expires && current()

    private fun finish(body: String) {
        val callback = pending?.reply
        pending = null
        review = null
        swap = null
        duplicate = false
        if (callback != null) runCatching { callback(body) }
    }

    fun reject(call: SiteCall, reason: BrowserIssue) {
        if (pending !== call) return
        if (call.action == BrowserRequest.Connect && reason == BrowserIssue.Denied) refused = true
        notice = reason
        finish(SiteReply.issue(reason))
    }

    fun receive(
        viewUrl: String?,
        origin: String?,
        mainFrame: Boolean,
        text: String?,
        reply: (String) -> Unit,
    ) {
        try {
            enforce(mainFrame && visible && active && committed && blocked == null &&
                BrowserAddress.parse(viewUrl)?.url == documentUrl &&
                origin?.removeSuffix("/") == site.origin && current(), BrowserIssue.Session)
            val request = BrowserRequest.read(text ?: throw BrowserRefusal(BrowserIssue.Wire))
            if (request is BrowserRequest.Disconnect) {
                enforce(request.session == grant, BrowserIssue.Session)
                connected = false
                clearReceipt()
                grant = null
                finish(SiteReply.issue(BrowserIssue.Session))
                reply(SiteReply.disconnected())
                return
            }
            enforce(pending == null, BrowserIssue.Busy)
            when (request) {
                BrowserRequest.Connect -> {
                    enforce(grant == null, BrowserIssue.Busy)
                    enforce(!refused, BrowserIssue.Denied)
                }
                is BrowserRequest.Propose -> {
                    enforce(grant == request.session && request.account == vault.address.value, BrowserIssue.Session)
                    enforce(member != null, BrowserIssue.Member)
                    enforce(seenPackets.size < 64 && seenPackets.add(request.requestId), BrowserIssue.Repeated)
                    clearReceipt()
                }
                is BrowserRequest.Disconnect -> return
            }
            notice = null
            val lifetime = if (request == BrowserRequest.Connect) 90_000L else 300_000L
            pending = SiteCall(document, request, clock() + lifetime, reply)
        } catch (failure: Exception) {
            val reason = (failure as? BrowserRefusal)?.issue ?: BrowserIssue.Wire
            if (mainFrame && reason !in setOf(BrowserIssue.Busy, BrowserIssue.Session)) notice = reason
            runCatching { reply(SiteReply.issue(reason)) }
        }
    }

    /** Called only after a native confirmation and a new verified squadron read. */
    fun consent(call: SiteCall) {
        if (!valid(call) || !visible || call.action != BrowserRequest.Connect) {
            reject(call, BrowserIssue.Session)
            return
        }
        val token = UUID.randomUUID().toString()
        grant = token
        connected = true
        finish(SiteReply.connected(vault, token))
    }

    fun offer(call: SiteCall, transfer: BrowserTransfer) {
        val action = call.action as? BrowserRequest.Propose
        if (!valid(call) || !visible || action == null || action.session != grant ||
            action.requestId != transfer.requestId || transfer.proposal.vault != vault.address.value ||
            transfer.proposal.multisig != vault.multisig.value || transfer.proposal.vaultIndex != vault.index ||
            transfer.proposal.creator != member?.value
        ) {
            reject(call, BrowserIssue.Session)
        } else if (!seenIntents.add(transfer.intentId)) {
            reject(call, BrowserIssue.Repeated)
        } else if (results.repeated(vault, member, transfer.intentId)) {
            duplicate = true
        } else review = transfer
    }

    fun offer(call: SiteCall, request: ImportedSwap) {
        val action = call.action as? BrowserRequest.Propose
        val scope = request.order.scope
        if (!valid(call) || !visible || !connected || action == null || action.session != grant ||
            action.requestId != request.requestId || action.account != vault.address.value ||
            scope.multisig != vault.multisig || scope.vaultIndex != vault.index || scope.member != member ||
            scope.vault != vault.address.value || review != null
        ) {
            reject(call, BrowserIssue.Session)
        } else if (!seenIntents.add(request.intentId)) {
            reject(call, BrowserIssue.Repeated)
        } else if (results.repeated(vault, member, request.intentId)) {
            duplicate = true
        } else swap = request
    }

    fun matches(call: SiteCall, request: ImportedSwap): Boolean {
        val action = call.action as? BrowserRequest.Propose ?: return false
        return swap === request && valid(call) && connected && action.session == grant &&
            action.requestId == request.requestId && action.account == vault.address.value
    }

    /** End the grant before notifying the site to prevent a callback from reopening the review. */
    fun declineForSeparateSwap(call: SiteCall, request: ImportedSwap): Boolean {
        if (!visible || !matches(call, request)) {
            reject(call, BrowserIssue.Session)
            return false
        }
        active = false
        reject(call, BrowserIssue.Denied)
        close()
        return true
    }

    fun submitted(call: SiteCall, request: ImportedSwap, result: SwapResult) {
        val attempt = when (result) {
            is SwapResult.Created -> result.attempt
            is SwapResult.Pending -> result.attempt
            is SwapResult.Stopped -> return reject(call, BrowserIssue.Denied)
        }
        val p = attempt.proposal
        val ref = ProposalReceipt(p.index, p.proposalAddress, result is SwapResult.Created, swap = true)
        if (!matches(call, request) || request.separateOnly || !ref.matches(vault) ||
            p.multisig != vault.multisig.value || p.vaultIndex != vault.index ||
            p.creator != member?.value || p.digest != request.messageDigest
        ) return reject(call, BrowserIssue.Session)
        // The site can throw, disconnect or start a new document during delivery.
        displayed = results.record(VaultResult(vault, p, true), ref.confirmed, request.intentId)
        receipt = ref
        finish(SiteReply.proposal(ref))
    }

    fun matches(call: SiteCall, transfer: BrowserTransfer): Boolean {
        val action = call.action as? BrowserRequest.Propose ?: return false
        return review === transfer && valid(call) && connected && action.session == grant &&
            action.requestId == transfer.requestId && action.account == vault.address.value
    }

    fun submitted(call: SiteCall, transfer: BrowserTransfer, result: ProposalReceipt) {
        if (!matches(call, transfer) || result.swap || !result.matches(vault)) {
            reject(call, BrowserIssue.Session)
            return
        }
        val p = SwapReceipt(vault.multisig.value, result.index, transfer.proposal.creator, vault.index,
            TransferProposal.sha256Hex(transfer.compactMessage))
        displayed = results.record(VaultResult(vault, p, false), result.confirmed, transfer.intentId)
        receipt = result
        finish(SiteReply.proposal(result))
    }
}
