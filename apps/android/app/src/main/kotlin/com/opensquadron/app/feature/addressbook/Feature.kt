package com.opensquadron.app.feature.addressbook

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.send.DeviceTransferJournal
import com.opensquadron.app.feature.send.SendFeature
import com.opensquadron.app.feature.send.parseRecipient
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import opensquadron.chaincore.model.Address

object AddressBookFeature : Feature {
    override val route = "addressbook"
    override val title = "Address book"
    override val placement = Placement.Menu
    override val screenId = "s07-book"
    override val order = 15

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val squadron = rememberSquadronSession().active
        Page {
            if (squadron == null) {
                Note("Choose a squadron to manage its saved recipients.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            } else key(squadron) {
                val app = LocalContext.current.applicationContext
                val previous = remember { runCatching { DeviceTransferJournal(app).load(squadron.value) } }
                if (previous.isFailure) Message("Couldn’t read the previous transfer. Check proposal history.")
                previous.getOrNull()?.proposal?.let { proposal ->
                    NavRow("Check proposal #${proposal.index}", "Vault ${proposal.vaultIndex} · Awaiting status", "s07-book-pending") {
                        nav.open(SendFeature.routeTo(squadron, proposal.vaultIndex))
                    }
                }
                Contacts(rememberBook(squadron))
            }
        }
    }
}

@Composable
internal fun Contacts(book: AddressBook, select: ((Contact) -> Unit)? = null) {
    val contacts = rememberContacts(book)
    var search by remember { mutableStateOf("") }
    var adding by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<Contact?>(null) }
    var removing by remember { mutableStateOf<Contact?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    Note("Saved on this phone for the current squadron. Always check the full address.")
    if (contacts.size > 3 || search.isNotEmpty()) {
        OutlinedTextField(search, { search = it.take(64) }, Modifier.fillMaxWidth().testTag("s07-book-search"),
            label = { Text("Name or address") }, singleLine = true)
    }
    if (select == null) {
        OsButton("Add recipient", { adding = true }, Modifier.testTag("s07-book-add"), tone = ButtonTone.Pass, wide = true)
    }
    val matches = contacts.filter { it.name.contains(search.trim(), ignoreCase = true) || it.address.value.contains(search.trim()) }
    if (contacts.isEmpty()) Note("No saved recipients yet.")
    else if (matches.isEmpty()) Note("No matching recipients.")
    error?.let { Message(it) }
    for (contact in matches) key(contact.address) {
        Panel {
            Text(contact.name, style = MaterialTheme.typography.titleMedium)
            KeyText(contact.address.value, full = true)
            if (select != null) {
                OsButton("Use address", { select(contact) }, Modifier.testTag("s07-pick-${contact.address.value}"), wide = true)
            } else if (removing != contact) {
                Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
                    TextButton(onClick = { editing = contact }) { Text("Rename") }
                    TextButton(onClick = { removing = contact }) { Text("Remove") }
                }
            } else {
                Note("Remove ${contact.name} from this phone?")
                OsButton("Remove recipient", {
                    error = if (book.remove(contact)) null else "Couldn’t remove this entry. Check it again."
                    removing = null
                }, tone = ButtonTone.Danger, wide = true)
                TextButton(onClick = { removing = null }) { Text("Keep recipient") }
            }
        }
    }
    if (adding || editing != null) {
        EditContact(book, editing, editing?.address) { adding = false; editing = null }
    }
}

@Composable
internal fun EditContact(book: AddressBook, original: Contact?, initial: Address?, close: () -> Unit) {
    var name by remember(original) { mutableStateOf(original?.name.orEmpty()) }
    var key by remember(original, initial) { mutableStateOf(initial?.value.orEmpty()) }
    var problem by remember { mutableStateOf<String?>(null) }
    val title = if (original == null) "Save recipient" else "Rename recipient"
    val address = parseRecipient(key)
    OsSheet(open = true, onClose = close, label = title, heading = title) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
            OutlinedTextField(name, { name = it; problem = null }, Modifier.fillMaxWidth().testTag("s07-book-name"),
                label = { Text("Name") }, singleLine = true)
            if (initial == null) {
                OutlinedTextField(key, { key = it; problem = null }, Modifier.fillMaxWidth().testTag("s07-book-key"),
                    label = { Text("Solana address") }, minLines = 2, maxLines = 4)
            }
            address?.let { KeyText(it.value, full = true) }
            problem?.let { Message(it) }
            OsButton("Save", {
                if (address == null) problem = "Enter a Solana address."
                else {
                    problem = book.save(name, address, original)
                    if (problem == null) close()
                }
            }, Modifier.testTag("s07-book-save"), tone = ButtonTone.Pass, wide = true)
        }
    }
}
