package com.opensquadron.app.feature.addressbook

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.feature.send.parseRecipient
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.util.Locale
import opensquadron.chaincore.model.Address

internal data class Contact(val address: Address, val name: String)

internal fun validName(text: String): Boolean = text.length in 1..48 && text == text.trim() &&
    text.none { it.isISOControl() || it.category == CharCategory.FORMAT } && text.any { it.isLetterOrDigit() }

/** A local display label can never change the key used to construct a proposal. */
internal class AddressBook(context: Context, private val squadron: Address) {
    val prefs = context.applicationContext.getSharedPreferences("recipient-labels", Context.MODE_PRIVATE)
    private val prefix = "$SOLANA_MAINNET/${squadron.value}/"

    fun list(): List<Contact> = prefs.all.mapNotNull { (key, value) ->
        if (!key.startsWith(prefix) || value !is String || !validName(value)) return@mapNotNull null
        val address = parseRecipient(key.removePrefix(prefix)) ?: return@mapNotNull null
        Contact(address, value)
    }.sortedBy { it.name.lowercase(Locale.ROOT) }

    fun save(name: String, address: Address, original: Contact? = null): String? = synchronized(lock) {
        val label = name.trim()
        val current = list()
        when {
            !validName(label) -> "Use a name with 1–48 characters and no hidden formatting."
            parseRecipient(address.value) != address || address == squadron -> "Choose a different wallet or vault address."
            original != null && (original !in current || original.address != address) -> "This entry changed. Check it again."
            current.any { it != original && it.address == address } -> "This address is already saved."
            current.any { it != original && it.name.equals(label, ignoreCase = true) } -> "Choose a different name."
            !prefs.edit().putString(prefix + address.value, label).commit() -> "Couldn’t save this contact."
            else -> null
        }
    }

    fun remove(contact: Contact): Boolean = synchronized(lock) {
        contact in list() && prefs.edit().remove(prefix + contact.address.value).commit()
    }

    private companion object { val lock = Any() }
}

@Composable
internal fun rememberBook(squadron: Address): AddressBook {
    val app = LocalContext.current.applicationContext
    return remember(squadron, app) { AddressBook(app, squadron) }
}

@Composable
internal fun rememberContacts(book: AddressBook): List<Contact> {
    var contacts by remember(book) { mutableStateOf(book.list()) }
    DisposableEffect(book) {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> contacts = book.list() }
        book.prefs.registerOnSharedPreferenceChangeListener(listener)
        onDispose { book.prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    return contacts
}
