package com.opensquadron.app.feature.send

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
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import java.math.BigInteger
import kotlinx.coroutines.delay
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal

internal fun sol(lamports: BigInteger) = Fmt.rawToExact(lamports.toString(), 9) + " SOL"

private fun TransferProposal.amountLabel(): String {
    val token = asset as? TransferAsset.Token
    val row = Holding(vaultIndex, token?.mint ?: "SOL", amountRaw, token?.decimals ?: 9)
    return "${row.exact} ${row.name}"
}

@Composable
internal fun Review(
    review: TransferReview,
    recipientName: String?,
    edit: () -> Unit,
    submit: () -> Unit,
    source: ImportedTransfer? = null,
) {
    val state = review.state
    val draft = state.draft
    val p = state.proposal
    var elapsed by remember(review) { mutableStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(review) {
        while (review.current(elapsed)) {
            delay(1_000)
            elapsed = SystemClock.elapsedRealtime()
        }
    }
    val active = review.current(elapsed) && source?.current() != false
    val token = p.asset as? TransferAsset.Token
    val offCurve = remember(p.recipient) { !Pda.isOnCurve(Base58.address(p.recipient)) }
    Heading("Review proposal #${p.index}")
    if (source != null) {
        Panel {
            Note("Requested by")
            Text(source.origin, style = MaterialTheme.typography.titleMedium)
            Note("The site can request a proposal. Your wallet and the verified accounts decide what can be signed.")
        }
    }
    Panel(Modifier.testTag("s07-review")) {
        Note("Recipient gets on execution")
        Text(p.amountLabel(), style = MaterialTheme.typography.headlineMedium.copy(fontFeatureSettings = "tnum"))
        if (recipientName != null) Text(recipientName, style = MaterialTheme.typography.titleMedium)
        else ToneTag(TagTone.Review, "Unsaved recipient")
        KeyText(p.recipient, Modifier.testTag("s07-payee"), full = true)
        if (offCurve) Note("This address is controlled by a program. Verify the intended vault or program.")
        if (token != null) {
            Note(if (draft.holding.token2022) "Token-2022 mint" else "Token mint")
            KeyText(token.mint, full = true)
            Note("Recipient token account")
            KeyText(p.destination, full = true)
        }
        p.memo?.let {
            Note("Public memo")
            Text(it)
        }
    }
    Panel {
        Heading("Vault ${p.vaultIndex}")
        KeyText(p.vault, full = true)
        Note("Balance after execution", Modifier.testTag("s07-preview-after"))
        Text("${draft.after} ${draft.holding.name}", style = MaterialTheme.typography.titleLarge)
        if (state.requiresAta) {
            Fee("New token account rent", review.cost.tokenRent, "s07-ata-rent")
            Note("Paid by the vault on execution. ${sol(state.nativeBalance - review.cost.tokenRent)} remains.")
        }
        ToneTag(TagTone.Pass, "Simulated as vault", Modifier.testTag("s07-sim-tag"))
        Note("Both providers checked slot ${state.accounts.slot} or later. Execution depends on future balances.")
    }
    Panel {
        Heading("Wallet cost now")
        Text(sol(review.cost.walletCost), style = MaterialTheme.typography.titleLarge)
        Fee("Network fee", review.cost.fee, "s07-preview-fee")
        Fee("Proposal rent", review.cost.proposalRent, "s07-preview-rent")
        Note("The proposal and transaction accounts hold rent until closed.")
        Note("Signing wallet · Solana mainnet")
        KeyText(p.creator, full = true)
    }
    var details by remember(review) { mutableStateOf(false) }
    TextButton(onClick = { details = !details }, modifier = Modifier.testTag("s07-details")) {
        Text(if (details) "Hide transaction details" else "Show transaction details")
    }
    if (details) {
        Panel {
            Note("Squadron")
            KeyText(p.multisig, full = true)
            Note("Proposal account")
            KeyText(p.proposalAddress, full = true)
            if (token != null) {
                Note("Vault token account")
                KeyText(p.source, full = true)
                Note("Token program")
                KeyText(token.program, full = true)
            }
            Text("Raw amount · ${p.amountRaw}")
            Note("Vault message SHA-256")
            KeyText(p.intent().payloadHash, full = true)
            source?.let {
                Note("Imported request SHA-256")
                KeyText(it.requestHash, full = true)
            }
            Note("Last valid block height · ${review.block.expires}")
        }
    }
    val votes = state.roster.threshold
    val voteText = if (votes == 1) "one approval" else "$votes approvals"
    val lock = state.roster.timeLock.takeIf { it > 0 }?.let { " and a $it-second time lock" }.orEmpty()
    Note("This creates a proposal. Execution requires $voteText$lock. You can vote separately.")
    if (active) {
        HoldToConfirm(
            verb = HoldVerb.Propose, objectName = "${p.amountLabel()} to ${p.recipient}", onConfirm = submit,
            modifier = Modifier.fillMaxWidth().testTag("s07-create"),
        )
        Note("Review valid for ${((MAX_QUOTE_AGE_MS - (elapsed - review.reviewedAt)) + 999) / 1000} seconds.")
    } else {
        Message(if (source?.current() == false) "This site request is no longer active." else EXPIRED)
    }
    OsButton(if (source != null) "Close" else "Edit transfer", edit, Modifier.testTag("s07-edit"), wide = true)
}

@Composable
private fun Fee(label: String, amount: BigInteger, tag: String) {
    Row(Modifier.fillMaxWidth().testTag(tag), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Note(label, Modifier.weight(1f))
        Text(sol(amount), Modifier.weight(1f))
    }
}

@Composable
private fun Record(attempt: PendingTransfer, confirmedSignature: Boolean) {
    val p = attempt.proposal
    Panel {
        Note("Vault ${p.vaultIndex} · Solana mainnet")
        Text(p.amountLabel(), style = MaterialTheme.typography.titleLarge)
        Note("Recipient")
        KeyText(p.recipient, full = true)
        (p.asset as? TransferAsset.Token)?.let {
            Note("Mint")
            KeyText(it.mint, full = true)
        }
        Note("Proposed by")
        KeyText(p.creator, full = true)
        Note("Proposal account")
        KeyText(p.proposalAddress, full = true)
        attempt.signature?.let {
            Note(if (confirmedSignature) "Confirmed signature" else "Expected signature")
            KeyText(it.value, full = true)
        }
        Fee("Network fee", attempt.cost.fee, "s07-receipt-fee")
        Fee("Proposal rent", attempt.cost.proposalRent, "s07-receipt-rent")
    }
}

@Composable
internal fun Pending(attempt: PendingTransfer, retry: () -> Unit) {
    Heading("Checking proposal #${attempt.proposal.index}")
    Note("Confirmation is still uncertain. Check status before creating another proposal.")
    OsButton("Check status", retry, Modifier.testTag("s07-status"), wide = true, tone = ButtonTone.Pass)
    Record(attempt, false)
}

@Composable
internal fun Receipt(result: TransferResult.Created, nav: ShellNavigator, features: List<Feature>) {
    val attempt = result.attempt
    val p = attempt.proposal
    Heading(if (result.confirmedSignature) "Proposal #${p.index} created" else "Matching proposal #${p.index} found")
    Note("Verified at slot ${result.slot}. Check the proposal for votes and execution status.")
    val route = AppLinks.resolveRoute(AppLink.Proposal(Address(p.multisig), U64(p.index)), features)
    if (route != null) OsButton("View proposal", { nav.open(route) }, tone = ButtonTone.Pass, wide = true)
    OsButton("Done", { nav.back() }, wide = true)
    Record(attempt, result.confirmedSignature)
}
