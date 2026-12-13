package com.opensquadron.app.feature.send

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.OsButton
import java.net.URI
import kotlinx.coroutines.launch
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal

/**
 * A parsed browser request. Raw bytes are hashed for comparison only. Neither the transaction
 * nor its message, account order, blockhash or fee payer is used to build a signing request.
 * [isCurrent] must bind the exact original bytes, host and current browser session.
 */
internal class ImportedTransfer(
    val multisig: Address,
    val vaultIndex: Int,
    val creator: Address,
    val recipient: Address,
    val asset: TransferAsset,
    val amountRaw: String,
    compactMessage: ByteArray,
    requestBytes: ByteArray,
    val origin: String,
    val additional: AdditionalPayments?,
    val lookups: TransferLookups? = null,
    private val isCurrent: () -> Boolean,
) {
    constructor(
        multisig: Address, vaultIndex: Int, creator: Address, recipient: Address, asset: TransferAsset,
        amountRaw: String, compactMessage: ByteArray, requestBytes: ByteArray, origin: String, isCurrent: () -> Boolean,
    ) : this(multisig, vaultIndex, creator, recipient, asset, amountRaw, compactMessage, requestBytes, origin, null, null, isCurrent)

    init {
        require(origin.length in 1..253 && origin.all { it.code in 33..126 } &&
            URI("https://$origin").host == origin && !origin.endsWith('.'))
        require(vaultIndex in 0..255 && compactMessage.size in 1..1232 && requestBytes.size in 1..16_384)
        require(amountRaw.matches(Regex("[1-9][0-9]{0,19}")) && amountRaw.toBigInteger().bitLength() <= 64)
        require(parseRecipient(recipient.value) == recipient)
        val recipients = listOf(recipient.value) + additional?.lines.orEmpty().map { it.recipient }
        require(recipients.all { parseRecipient(it)?.value == it })
        require((recipients.distinct().size < recipients.size) == (additional?.repeatedRequest != null))
    }

    private val compact = compactMessage.copyOf()
    val requestHash = TransferProposal.sha256Hex(requestBytes.copyOf())

    init {
        additional?.repeatedRequest?.let { require(it == requestHash) }
        require(lookups == null || lookups.requestHash == requestHash)
    }

    fun current(): Boolean = runCatching(isCurrent).getOrDefault(false)

    fun matches(proposal: TransferProposal): Boolean =
        current() && proposal.multisig == multisig.value && proposal.vaultIndex == vaultIndex &&
            proposal.creator == creator.value && proposal.recipient == recipient.value &&
            proposal.additional == additional && proposal.asset == asset && proposal.amountRaw == amountRaw && proposal.memo == null &&
            compact.contentEquals(proposal.compactMessage())

    suspend fun preview(scope: SendScope, rpc: TransferRpc, workflow: TransferWorkflow): TransferReview {
        ensureTransfer(current() && scope.creator == creator && scope.multisig == multisig &&
            scope.vaultIndex == vaultIndex && rpc.pair == scope.endpoints, CHANGED)
        rpc.mainnet()
        val vault = scope.vault.value
        val token = asset as? TransferAsset.Token
        val source = token?.associatedAddress(vault) ?: vault
        val accounts = rpc.verified(if (token == null) listOf(vault) else listOf(token.mint, source), lookups?.slot ?: 0)
        val holding = if (token == null) {
            Holding(vaultIndex, "SOL", accounts[vault].lamports().toString(), 9)
        } else {
            checkMint(accounts[token.mint], token)
            val balance = checkedToken(accounts[source], token, vault)
            Holding(vaultIndex, token.mint, balance.toString(), token.decimals, token2022 = token.program == Programs.TOKEN_2022)
        }
        val extra = additional?.withVerifiedLines(additional.lines.map { it.copy(createRecipientAccount = false) })
        return workflow.preview(TransferDraft(scope, holding, amountRaw, recipient, null, extra, lookups), accounts.slot, ::matches)
    }
}

/** Place in a scrollable native sheet. The site gets a proposal reference only. */
@Composable
internal fun ImportedTransferReview(
    request: ImportedTransfer,
    onClose: () -> Unit,
    onSubmitted: (index: String, proposalPda: String, confirmed: Boolean) -> Unit,
) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val session = rememberSquadronSession()
    val app = LocalContext.current.applicationContext
    key(request) {
        // Pin providers at sheet creation. Changing a setting invalidates the entire review.
        val scope = remember { SendScope(request.multisig, request.vaultIndex, request.creator, session.endpoints) }
        val active = remember {
            { expected: SendScope ->
                val current = session.directory.session()
                AppLock.Main.state.value != LockState.Locked && current.active == expected.multisig &&
                    current.member == expected.creator && current.endpoints == expected.endpoints && request.current()
            }
        }
        val workflow = remember { TransferWorkflow.live(app, scope, active) }
        val rpc = remember { DualTransferRpc(scope.endpoints) }
        ImportedTransferPanel(request, scope, rpc, workflow, active, onClose, onSubmitted)
    }
}

/** Native review owns verification, hold and the exact pending/confirmed callback for one request. */
@Composable
internal fun ImportedTransferPanel(
    request: ImportedTransfer,
    scope: SendScope,
    rpc: TransferRpc,
    workflow: TransferWorkflow,
    active: (SendScope) -> Boolean,
    onClose: () -> Unit,
    onSubmitted: (index: String, proposalPda: String, confirmed: Boolean) -> Unit,
) {
    key(request) {
        val work = rememberCoroutineScope()
        var review by remember { mutableStateOf<TransferReview?>(null) }
        var busy by remember { mutableStateOf<String?>("Verifying the site request…") }
        var status by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(request) {
            try {
                ensureTransfer(active(scope), CHANGED)
                review = request.preview(scope, rpc, workflow)
            } catch (failure: Exception) {
                status = transferProblem(failure)
            } finally {
                busy = null
            }
        }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
            val ready = review
            if (busy != null) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note(busy.orEmpty())
            } else if (status != null || ready == null) {
                Message(status ?: CHANGED)
                OsButton("Close", onClose, wide = true)
            } else {
                val send: (String?) -> Unit = { acknowledged ->
                    if (busy == null && status == null) {
                        busy = "Checking the proposal…"
                        work.launch {
                            try {
                                ensureTransfer(request.matches(ready.proposal), CHANGED)
                                val result = workflow.submit(ready, acknowledged) { busy = it }
                                when (result) {
                                    is TransferResult.Stopped -> status = result.detail
                                    is TransferResult.Created, is TransferResult.Pending -> {
                                        val created = result is TransferResult.Created
                                        status = if (created) "Proposal created." else "Check status in Send before trying again."
                                        if (active(scope) && request.matches(ready.proposal)) {
                                            onSubmitted(ready.proposal.index, ready.proposal.proposalAddress, created)
                                        }
                                    }
                                }
                            } catch (failure: Exception) {
                                status = transferProblem(failure)
                            } finally {
                                busy = null
                            }
                        }
                    }
                }
                Review(ready, null, onClose, submit = { send(null) }, source = request, confirmedRepeat = { send(it) })
            }
        }
    }
}
