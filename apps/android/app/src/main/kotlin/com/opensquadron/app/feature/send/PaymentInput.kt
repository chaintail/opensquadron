package com.opensquadron.app.feature.send

import android.content.ClipboardManager
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.feature.assets.PaymentAsset
import com.opensquadron.app.feature.squadrons.MAX_RECIPIENT_TEXT
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.QrReader
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import kotlinx.coroutines.launch
import opensquadron.chaincore.model.Address

internal typealias CopyPayment = suspend (PaymentOffer, () -> Boolean) -> Unit

/** Only plain text from the one item explicitly requested. No URI resolution or intent coercion. */
internal fun readRecipientClipboard(context: Context): RecipientInput {
    val failure = RecipientInput.Invalid("Copy one Solana address or payment request, then paste it here.")
    return try {
        val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip ?: return failure
        if (clip.itemCount != 1) return failure
        val item = clip.getItemAt(0)
        val text = item.text ?: return failure
        if (item.intent != null || item.uri != null || text.length > MAX_RECIPIENT_TEXT) return failure
        captureRecipient(text.toString())
    } catch (_: RuntimeException) {
        failure
    }
}

@Composable
private fun RecipientScan(select: (RecipientInput) -> Unit) {
    var scanned by remember { mutableStateOf<Address?>(null) }
    val key = scanned
    if (key == null) {
        Note("Show one Solana address or Solana Pay request.")
        QrReader(
            enabled = true, parse = { captureRecipient(it, qr = true) }, tag = "s07-qr",
            invalid = "Couldn’t read one complete code. Try another image or paste the text.",
            singleRecipient = true,
        ) {
            if (it is RecipientInput.Plain) scanned = it.address else select(it)
        }
    } else {
        Note("Check the full address against the intended recipient.")
        KeyText(key.value, Modifier.testTag("s07-scanned"), full = true)
        OsButton("Use this address", { select(RecipientInput.Plain(key)) }, tone = ButtonTone.Pass, wide = true)
        TextButton(onClick = { scanned = null }) { Text("Scan again") }
    }
}

@Composable
private fun EnterRequest(close: () -> Unit, select: (RecipientInput) -> Unit) {
    var text by remember { mutableStateOf("") }
    var problem by remember { mutableStateOf<String?>(null) }
    OutlinedTextField(
        value = text,
        onValueChange = {
            val over = it.length > MAX_RECIPIENT_TEXT
            text = if (over) "" else it
            problem = if (over) "This request is too long." else null
        },
        modifier = Modifier.fillMaxWidth().testTag("s07-request-text"),
        label = { Text("Solana Pay link") },
        minLines = 2, maxLines = 5, isError = problem != null,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
    )
    problem?.let { Message(it) }
    OsButton("Check request", {
        when (val captured = captureRecipient(text)) {
            is RecipientInput.Request -> select(captured)
            is RecipientInput.Invalid -> problem = captured.problem
            is RecipientInput.Plain -> problem = "Use the Recipient field for an address without payment details."
        }
    }, Modifier.testTag("s07-request-check"), enabled = text.isNotBlank(), wide = true)
    TextButton(onClick = close) { Text("Cancel") }
}

private class ReviewLifetime { var active = true }

@Composable
internal fun PaymentSheet(
    offer: PaymentOffer?, scanning: Boolean, cancel: () -> Unit, select: (RecipientInput) -> Unit, copy: CopyPayment,
) {
    val title = when {
        offer != null -> "Solana Pay request"
        scanning -> "Scan recipient"
        else -> "Enter a Solana Pay request"
    }
    val lifecycle = (LocalActivity.current as? ComponentActivity)?.lifecycle
    val lifetime = remember(offer, lifecycle) { ReviewLifetime() }
    val dismiss: () -> Unit = {
        if (lifetime.active) {
            lifetime.active = false
            cancel()
        }
    }
    // Leaving to choose a picture is expected while scanning. Once the request
    // is on screen, backgrounding must invalidate any outstanding balance check.
    if (offer != null) DisposableEffect(lifetime) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) dismiss() }
        lifecycle?.addObserver(observer)
        onDispose {
            lifetime.active = false
            lifecycle?.removeObserver(observer)
        }
    }
    // Keep the same modal window as a gallery or text request becomes a review.
    // Replacing a dismissing dialog with a second window can leave the offer hidden.
    OsSheet(true, dismiss, title, heading = title) {
        when {
            offer != null -> PaymentTerms(offer, lifetime, dismiss, copy)
            scanning -> RecipientScan(select)
            else -> EnterRequest(dismiss, select)
        }
    }
}

@Composable
private fun PaymentTerms(offer: PaymentOffer, lifetime: ReviewLifetime, dismiss: () -> Unit, copy: CopyPayment) {
    val work = rememberCoroutineScope()
    var checking by remember(offer) { mutableStateOf(false) }
    val request = offer.request
    val asset = request.asset
    Note("From vault ${offer.scope.vaultIndex} · Solana mainnet")
    val total = request.amount?.let { "${it.exact} ${asset.name}" } ?: "Choose an amount in ${asset.name}"
    Text(total, Modifier.testTag("s07-request-amount"), style = MaterialTheme.typography.headlineSmall)
    Note("Recipient address")
    KeyText(request.recipient.value, Modifier.testTag("s07-request-owner"), full = true)
    Note("Sending vault")
    KeyText(offer.scope.vault.value, Modifier.testTag("s07-request-vault"), full = true)
    if (asset != PaymentAsset.SOL) {
        Note("${asset.name} mint")
        KeyText(asset.mint, Modifier.testTag("s07-request-mint"), full = true)
        Note("Send from the associated account")
        KeyText(offer.source, Modifier.testTag("s07-request-source"), full = true)
    }
    if (request.label != null || request.message != null) {
        Panel(Modifier.testTag("s07-request-note")) {
            Text("Unverified text from the requester", style = MaterialTheme.typography.titleSmall)
            request.label?.let { Text(it) }
            request.message?.let { Text(it) }
            Note("This text stays out of the draft and memo.")
        }
    }
    Note("Verify the recipient independently. Copying fills an editable draft. Members must approve and execute any proposal.")
    if (offer.replaces) Note(if (request.amount == null)
        "This replaces your recipient and clears the amount." else "This replaces your recipient and amount.")
    if (offer.fields.memo.isNotEmpty()) Note("Your existing memo will stay in the draft.")
    OsButton(if (checking) "Checking balances…" else if (offer.replaces) "Replace in draft" else "Copy to draft", {
        if (!checking && lifetime.active) {
            checking = true
            work.launch {
                try {
                    copy(offer) { lifetime.active }
                } finally {
                    checking = false
                }
            }
        }
    }, Modifier.testTag("s07-request-copy"), tone = ButtonTone.Pass, wide = true, enabled = !checking)
    OsButton("Cancel", dismiss, Modifier.testTag("s07-request-cancel"), wide = true)
}
