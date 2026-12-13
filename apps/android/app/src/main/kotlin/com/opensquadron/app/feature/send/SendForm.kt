package com.opensquadron.app.feature.send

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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.addressbook.Contacts
import com.opensquadron.app.feature.addressbook.EditContact
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.SourceState
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.MAX_RECIPIENT_TEXT
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferProposal

internal data class SendFields(
    val mint: String = "SOL",
    val lines: List<PaymentFields> = listOf(PaymentFields()),
    val memo: String = "",
    val payment: PaymentOrigin? = null,
) {
    fun selectAsset(mint: String) = copy(mint = mint, payment = null, lines = lines.map { it.copy(amount = "") })

    fun draft(scope: SendScope, holding: Holding): TransferDraft {
        ensureTransfer(mint == holding.mint && lines.size in 1..TransferProposal.MAX_RECIPIENTS, CHANGED)
        ensureTransfer(payment == null || payment.source == holding, REQUEST_CHANGED)
        return formDraft(scope, holding, lines.first().amount, lines.first().recipient, memo, lines.drop(1))
    }
}

internal fun parseRawRecipient(text: String): Address? = if (text == text.trim()) parseRecipient(text) else null

private enum class InputSheet { Book, Scan, Save, Request }

/** Every clipboard, text and scanner event belongs to a single revision of the manual form. */
private class RecipientSession {
    var active = true
    var row by mutableStateOf<Long?>(null)
    var offer by mutableStateOf<PaymentOffer?>(null)
    var problem by mutableStateOf<String?>(null)
    fun clear(next: Long? = null) {
        row = next
        offer = null
        problem = null
    }
}

@Composable
internal fun SendForm(
    scope: SendScope,
    balances: SendBalances,
    selected: Holding,
    fields: SendFields,
    book: AddressBook,
    contacts: List<Contact>,
    error: String?,
    change: (SendFields) -> Unit,
    refresh: () -> Unit,
    preview: () -> Unit,
    copyPayment: CopyPayment? = null,
) {
    val focus = LocalFocusManager.current
    var choosing by remember(scope, balances) { mutableStateOf(false) }
    val session = remember(scope, balances, selected, fields, contacts) { RecipientSession() }
    DisposableEffect(session) { onDispose { session.active = false } }
    val multi = fields.lines.size > 1
    val first = fields.lines.first()
    fun update(line: PaymentFields) {
        change(fields.copy(lines = fields.lines.map { if (it.id == line.id) line else it }))
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("From vault ${scope.vaultIndex}", Modifier.weight(1f).testTag("s07-vault"),
            style = MaterialTheme.typography.titleLarge)
        TextButton(onClick = refresh, modifier = Modifier.testTag("s07-refresh")) { Text("Refresh") }
    }
    if (balances.assets.none { spendable(it).signum() > 0 }) {
        Panel {
            Heading("No funds available to send")
            Note("Send uses SOL above the rent reserve or a supported associated token account.")
        }
        UnavailableSources(balances, scope)
        return
    }
    Panel {
        if (balances.assets.size == 1) {
            Text(selected.name, Modifier.testTag("s07-asset"), style = MaterialTheme.typography.titleMedium)
        } else {
            NavRow(selected.name, "Choose asset", "s07-asset") {
                focus.clearFocus()
                choosing = true
            }
        }
        if (selected.mint != "SOL") {
            Note(if (selected.token2022) "Token-2022 mint" else "Token mint")
            KeyText(selected.mint, full = true)
        }
        Note("Available · ${Fmt.rawToExact(spendable(selected).toString(), selected.decimals)} ${selected.name}",
            Modifier.testTag("s07-available"))
        val source = balances.sources[selected.mint]
        if (source != null && source.state == SourceState.Available && source.vault == scope.vault &&
            source.source?.raw?.toString() == selected.raw) SelectedSource(source, selected)
        if (!multi) {
            AmountEditor(first, "s07-amount", "Amount", ::update)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                for (percent in listOf(25, 50, 100)) {
                    val max = percent == 100
                    TextButton(
                        onClick = { update(first.copy(amount = shortcut(selected, percent))) },
                        modifier = Modifier.testTag("s07-quick-" + if (max) "max" else percent.toString()),
                    ) { Text(if (max) "Max" else "$percent%") }
                }
            }
        }
        if (selected.mint == "SOL") Note("Keeps 0.00089088 SOL in the vault for rent.")
        else if (source == null) Note("Available in the vault’s associated token account.")
    }
    UnavailableSources(balances, scope)
    val parsed = fields.lines.map { parseRecipient(it.recipient) }
    fields.lines.forEachIndexed { index, line ->
        key(line.id) {
            val duplicate = parsed[index] != null && parsed.count { it == parsed[index] } > 1
            PaymentEditor(scope, selected, line, index + 1, multi, duplicate, book, contacts, ::update,
                fields, balances, session, copyPayment) {
                focus.clearFocus()
                change(fields.copy(
                    lines = fields.lines.filterNot { it.id == line.id },
                    payment = fields.payment?.takeUnless { it.lineId == line.id },
                ))
            }
        }
    }
    if (fields.lines.size < TransferProposal.MAX_RECIPIENTS) {
        TextButton(onClick = {
            focus.clearFocus()
            val next = PaymentFields(id = fields.lines.maxOf { it.id } + 1)
            change(fields.copy(lines = fields.lines + next))
        }, modifier = Modifier.testTag("s07-add-recipient")) { Text("Add recipient") }
    }
    if (multi) {
        val total = runCatching {
            fields.lines.fold(java.math.BigInteger.ZERO) { sum, line -> sum + parseAmount(line.amount, selected).toBigInteger() }
        }.getOrNull()
        if (total != null) {
            Note("${fields.lines.size} recipients · One proposal")
            Text("${Fmt.rawToExact(total.toString(), selected.decimals)} ${selected.name} total",
                Modifier.testTag("s07-total"), style = MaterialTheme.typography.titleLarge)
            if (total > spendable(selected)) Message(INSUFFICIENT)
        }
    }
    OutlinedTextField(
        fields.memo, { change(fields.copy(memo = it)) },
        Modifier.fillMaxWidth().testTag("s07-memo"),
        label = { Text("Memo (optional)") },
        supportingText = { Text("Public on chain · ${fields.memo.toByteArray().size}/120 bytes") },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }), singleLine = true,
    )
    error?.let { Message(it, modifier = Modifier.testTag("s07-input-problem")) }
    OsButton("Review proposal", {
        focus.clearFocus()
        if (session.row == null) preview()
    }, Modifier.testTag("s07-preview"), tone = ButtonTone.Pass, wide = true, enabled = session.row == null)
    Note("Funds move only after the squadron approves and executes the proposal.")
    Note("Solana mainnet · Wallet ${Fmt.shortKey(scope.creator.value)}")

    if (choosing) OsSheet(true, { choosing = false }, "Choose asset", heading = "Choose asset") {
        for (item in balances.assets) {
            Panel {
                val available = Fmt.rawToExact(spendable(item).toString(), item.decimals)
                Text("$available ${item.name} available", style = MaterialTheme.typography.titleMedium)
                val source = balances.sources[item.mint]
                if (source != null && source.separateRaw.signum() > 0) {
                    Note("From the associated account · ${source.exact(source.total)} ${item.name} held")
                }
                if (item.mint != "SOL") KeyText(item.mint, full = true)
                OsButton("Choose ${item.name}", {
                    if (item.mint != fields.mint) change(fields.selectAsset(item.mint))
                    choosing = false
                }, Modifier.testTag("s07-asset-${item.mint}"), wide = true)
            }
        }
    }
}

@Composable
private fun AmountEditor(line: PaymentFields, tag: String, label: String, change: (PaymentFields) -> Unit) {
    OutlinedTextField(
        line.amount,
        { change(line.copy(amount = it)) },
        Modifier.fillMaxWidth().testTag(tag),
        label = { Text(label) },
        textStyle = MaterialTheme.typography.headlineSmall.copy(fontFeatureSettings = "tnum"),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Next),
        singleLine = true,
    )
}

@Composable
private fun PaymentEditor(
    scope: SendScope, asset: Holding, line: PaymentFields, number: Int, multi: Boolean, duplicate: Boolean,
    book: AddressBook, contacts: List<Contact>, change: (PaymentFields) -> Unit,
    fields: SendFields, balances: SendBalances, session: RecipientSession, copyPayment: CopyPayment?, remove: () -> Unit,
) {
    val app = LocalContext.current.applicationContext
    val focus = LocalFocusManager.current
    var sheet by remember(session) { mutableStateOf<InputSheet?>(null) }
    val address = parseRecipient(line.recipient)
    val own = address == scope.multisig || address == scope.vault || address?.value == asset.mint
    val contact = contacts.firstOrNull { it.address == address }
    val suffix = if (number == 1) "" else "-$number"
    fun setAddress(value: String) {
        if (!session.active) return
        session.clear()
        change(line.copy(recipient = value))
    }
    fun open(next: InputSheet) {
        focus.clearFocus()
        session.clear(line.id)
        sheet = next
    }
    fun close() {
        sheet = null
        session.clear()
    }
    fun capture(input: RecipientInput) {
        if (!session.active) return
        focus.clearFocus()
        sheet = null
        session.clear(line.id)
        when (input) {
            is RecipientInput.Plain -> setAddress(input.address.value)
            is RecipientInput.Invalid -> session.problem = input.problem
            is RecipientInput.Request -> try {
                ensureTransfer(copyPayment != null, REQUEST_CHANGED)
                session.offer = PaymentOffer.check(input, scope, balances, fields, asset)
            } catch (failure: SendStop) {
                session.problem = failure.detail
            }
        }
    }
    Panel {
        if (multi) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Recipient $number", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                TextButton(onClick = remove, modifier = Modifier.testTag("s07-remove-$number")) { Text("Remove") }
            }
            AmountEditor(line, "s07-amount$suffix", "Amount · ${asset.name}", change)
        } else Heading("Recipient")
        OutlinedTextField(
            line.recipient, { value ->
                if (value.length > MAX_RECIPIENT_TEXT || mentionsPayment(value) || "://" in value) {
                    capture(captureRecipient(value))
                } else if (value.length <= 256) setAddress(value)
                else capture(RecipientInput.Invalid(SIMPLE_REQUEST))
            },
            Modifier.fillMaxWidth().testTag("s07-recipient$suffix"),
            label = { Text(if (multi) "Solana address" else "Address or Solana Pay") }, minLines = 2, maxLines = 4,
            isError = duplicate || own || (line.recipient.isNotBlank() && address == null),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next),
        )
        if (own) Message("Choose another address. This is the source vault, squadron or mint.")
        if (duplicate) Message(DUPLICATE, modifier = Modifier.testTag("s07-duplicate-$number"))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(onClick = { capture(readRecipientClipboard(app)) },
                modifier = Modifier.testTag("s07-paste$suffix")) { Text("Paste") }
            TextButton(onClick = { open(InputSheet.Scan) },
                modifier = Modifier.testTag("s07-scan$suffix")) { Text("Scan QR") }
            if (!multi && copyPayment != null) TextButton(onClick = { open(InputSheet.Request) },
                modifier = Modifier.testTag("s07-enter-request")) { Text("Enter link") }
        }
        if (session.row == line.id) session.problem?.let {
            Message(it, modifier = Modifier.testTag("s07-capture-error$suffix"))
            TextButton(onClick = ::close, modifier = Modifier.testTag("s07-capture-dismiss$suffix")) { Text("Dismiss") }
        }
        fields.payment?.takeIf { it.lineId == line.id }?.let { copied ->
            val message = when {
                line.recipient != copied.recipient || line.amount != copied.amount ->
                    "Edited after copying from Solana Pay. Verify the new details."
                copied.amount.isEmpty() -> "Address from Solana Pay. Choose your own amount."
                else -> "Copied from Solana Pay. Check the recipient and amount."
            }
            Note(message, Modifier.testTag("s07-payment-origin"))
        }
        NavRow("Address book", contact?.name, "s07-address-book$suffix") { open(InputSheet.Book) }
        if (address != null && contact == null && !own) {
            TextButton(onClick = { open(InputSheet.Save) }) { Text("Save recipient") }
        }
    }
    val stage = sheet
    val offer = session.offer?.takeIf { session.row == line.id && copyPayment != null }
    when {
        stage == InputSheet.Book -> OsSheet(true, ::close, "Address book", heading = "Address book") {
            Contacts(book) { setAddress(it.address.value); close() }
        }
        stage == InputSheet.Save -> EditContact(book, null, address, ::close)
        offer != null || stage == InputSheet.Scan || stage == InputSheet.Request -> {
            PaymentSheet(offer, stage == InputSheet.Scan, ::close, select = {
                if (stage != null && sheet == stage && session.offer == null) capture(it)
            }) { fresh, active ->
                copyPayment?.invoke(fresh) {
                    session.active && session.row == line.id && session.offer === fresh && active()
                }
            }
        }
    }
}
