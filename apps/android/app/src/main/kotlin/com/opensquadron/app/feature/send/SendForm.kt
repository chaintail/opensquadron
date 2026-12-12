package com.opensquadron.app.feature.send

import android.content.ClipboardManager
import android.content.Context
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
import androidx.compose.runtime.getValue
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
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.QrInput
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import opensquadron.chaincore.model.Address

internal data class SendFields(
    val mint: String = "SOL",
    val amount: String = "",
    val recipient: String = "",
    val memo: String = "",
)

internal fun parseRawRecipient(text: String): Address? = if (text == text.trim()) parseRecipient(text) else null

private enum class InputSheet { Asset, Book, Scan, Save }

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
) {
    val app = LocalContext.current.applicationContext
    val focus = LocalFocusManager.current
    var sheet by remember { mutableStateOf<InputSheet?>(null) }
    var pasteError by remember { mutableStateOf(false) }
    val address = parseRecipient(fields.recipient)
    val contact = contacts.firstOrNull { it.address == address }
    fun setAddress(value: String) {
        change(fields.copy(recipient = value))
        pasteError = false
    }
    fun openSheet(next: InputSheet) {
        focus.clearFocus()
        sheet = next
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text("From vault ${scope.vaultIndex}", Modifier.weight(1f).testTag("s07-vault"),
            style = MaterialTheme.typography.titleLarge)
        TextButton(onClick = refresh, modifier = Modifier.testTag("s07-refresh")) { Text("Refresh") }
    }
    Panel {
        if (balances.assets.size == 1) {
            Text(selected.name, Modifier.testTag("s07-asset"), style = MaterialTheme.typography.titleMedium)
        } else {
            NavRow(selected.name, "Choose asset", "s07-asset") { openSheet(InputSheet.Asset) }
        }
        if (selected.mint != "SOL") {
            Note(if (selected.token2022) "Token-2022 mint" else "Token mint")
            KeyText(selected.mint, full = true)
        }
        Note("Available · ${Fmt.rawToExact(spendable(selected).toString(), selected.decimals)} ${selected.name}")
        OutlinedTextField(
            fields.amount,
            { change(fields.copy(amount = it)) },
            Modifier.fillMaxWidth().testTag("s07-amount"),
            label = { Text("Amount") },
            textStyle = MaterialTheme.typography.headlineSmall.copy(fontFeatureSettings = "tnum"),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Next),
            singleLine = true,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
            for (percent in listOf(25, 50, 100)) {
                val max = percent == 100
                TextButton(
                    onClick = { change(fields.copy(amount = shortcut(selected, percent))) },
                    modifier = Modifier.testTag("s07-quick-" + if (max) "max" else percent.toString()),
                ) { Text(if (max) "Max" else "$percent%") }
            }
        }
        if (selected.mint == "SOL") Note("Keeps 0.00089088 SOL in the vault for rent.")
        else Note("Available in the vault’s associated token account.")
    }

    Panel {
        Heading("Recipient")
        OutlinedTextField(
            fields.recipient, { setAddress(it) },
            Modifier.fillMaxWidth().testTag("s07-recipient"),
            label = { Text("Solana address") }, minLines = 2, maxLines = 4,
            isError = fields.recipient.isNotBlank() && address == null,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next),
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
            TextButton(onClick = {
                val text = runCatching {
                    val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clipboard.primaryClip?.getItemAt(0)?.text?.toString()
                }.getOrNull()
                val value = text?.takeIf { it.length <= 256 }?.let(::parseRecipient)
                if (value == null) pasteError = true else setAddress(value.value)
            }, modifier = Modifier.testTag("s07-paste")) { Text("Paste") }
            TextButton(onClick = { openSheet(InputSheet.Scan) }, modifier = Modifier.testTag("s07-scan")) { Text("Scan QR") }
        }
        if (pasteError) Message("Copy a single Solana address, then paste it here.")
        NavRow("Address book", contact?.name, "s07-address-book") { openSheet(InputSheet.Book) }
        if (address != null && contact == null && address != scope.multisig && address != scope.vault &&
            address.value != selected.mint
        ) {
            TextButton(onClick = { openSheet(InputSheet.Save) }) { Text("Save recipient") }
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
        preview()
    }, Modifier.testTag("s07-preview"), tone = ButtonTone.Pass, wide = true)
    Note("The recipient gets funds only after the squadron approves and executes the proposal.")
    if (balances.missing) Note("Some tokens are unavailable. Only verified, supported associated accounts can send.")
    Note("Solana mainnet · Wallet ${Fmt.shortKey(scope.creator.value)}")

    fun close() { sheet = null }
    when (sheet) {
        InputSheet.Asset -> OsSheet(true, ::close, "Choose asset", heading = "Choose asset") {
            for (item in balances.assets) {
                Panel {
                    Text("${item.exact} ${item.name}", style = MaterialTheme.typography.titleMedium)
                    if (item.mint != "SOL") KeyText(item.mint, full = true)
                    OsButton("Choose ${item.name}", {
                        if (item.mint != fields.mint) change(fields.copy(mint = item.mint, amount = ""))
                        close()
                    }, Modifier.testTag("s07-asset-${item.mint}"), wide = true)
                }
            }
        }
        InputSheet.Book -> OsSheet(true, ::close, "Address book", heading = "Address book") {
            Contacts(book) { setAddress(it.address.value); close() }
        }
        InputSheet.Save -> EditContact(book, null, address, ::close)
        InputSheet.Scan -> RecipientScan(::close) { setAddress(it.value); close() }
        null -> Unit
    }
}

@Composable
internal fun RecipientScan(close: () -> Unit, select: (Address) -> Unit) {
    var scanned by remember { mutableStateOf<Address?>(null) }
    OsSheet(true, close, "Scan recipient", heading = "Scan recipient") {
        val key = scanned
        if (key == null) {
            Note("Use a QR containing only a Solana address.")
            QrInput(
                enabled = true, parse = ::parseRawRecipient, tag = "s07-qr",
                invalid = "Couldn’t read a raw Solana address. Payment links and invitations aren’t accepted.",
            ) { scanned = it }
        } else {
            Note("Check the full address against the intended recipient.")
            KeyText(key.value, Modifier.testTag("s07-scanned"), full = true)
            OsButton("Use this address", { select(key) }, tone = ButtonTone.Pass, wide = true)
            TextButton(onClick = { scanned = null }) { Text("Scan again") }
        }
    }
}
