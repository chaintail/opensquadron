package com.opensquadron.app.feature.squadrons

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import opensquadron.chaincore.model.Address

internal const val STOP = "Stop. The two providers disagree. Check your endpoints and try again."

/** The only entry from a squadron deep link. Opening the link never saves or changes selection. */
@Composable
fun SquadronLink(raw: String, nav: ShellNavigator) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val address = AppLinks.parseAddress(raw)
    if (address == null) {
        Page {
            Message("Invalid squadron address.")
            OsButton("Squadrons", { nav.open(SquadronsFeature.route) })
        }
        return
    }
    OpenSquadron(rememberSquadronSession(), nav, initial = address, onDismiss = nav::back)
}

@Composable
internal fun OpenSquadron(
    session: SquadronSession,
    nav: ShellNavigator,
    initial: Address? = null,
    searchFirst: Boolean = false,
    onDismiss: () -> Unit,
) {
    var preview by remember(initial, session.member) { mutableStateOf(initial) }
    var text by remember { mutableStateOf("") }
    var invalid by remember { mutableStateOf(false) }
    var searching by remember(session.member) { mutableStateOf(searchFirst && session.member != null) }
    var opened by remember { mutableStateOf(false) }
    fun close() {
        when {
            opened || initial != null -> onDismiss()
            preview != null -> preview = null
            searching -> searching = false
            else -> onDismiss()
        }
    }
    BackHandler { close() }
    val address = preview
    when {
        address != null -> {
            SquadronPreview(
                address = address,
                saved = session.saved.find { it.address == address },
                opened = opened,
                verify = { readSquadronIdentity(address, session.endpoints) },
                endpointsKey = session.endpoints,
                onSettings = { nav.open(SettingsFeature.route) },
                onClose = ::close,
                onOpen = { identity ->
                    if (session.directory.open(identity, session.endpoints)) {
                        val home = ShellRegistry.features.firstOrNull { it.screenId == "s05" && it.placement == Placement.Tab }
                        if (home == null) opened = true
                        else {
                            onDismiss()
                            nav.open(home.route)
                        }
                    }
                },
            )
        }
        searching && session.member != null -> DiscoveryPage(session, session.member, ::close) { preview = it }
        else -> Page {
            fun submit() {
                preview = parseSquadron(text)
                invalid = preview == null
            }
            Heading("Open a squadron")
            Panel {
                Note("Enter the multisig address or an OpenSquadron link. You can watch without a wallet.")
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it; invalid = false },
                    label = { Text("Address or link") },
                    modifier = Modifier.fillMaxWidth().testTag("s01-watch-input"),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { submit() }),
                    isError = invalid,
                    supportingText = if (invalid) ({ Text("Enter a Solana address or squadron link.") }) else null,
                )
                OsButton("Check address", ::submit, Modifier.testTag("s01-watch-open"),
                    tone = ButtonTone.Pass, wide = true, enabled = text.isNotBlank())
                QrInput(enabled = true) { text = it.value; preview = it; invalid = false }
            }
            if (session.member != null) {
                Panel {
                    NavRow("Find with my key", Fmt.shortKey(session.member.value), "s03-add-discover") { searching = true }
                }
            }
            TextButton(onClick = ::close) { Text("Cancel") }
        }
    }
}

@Composable
private fun DiscoveryPage(session: SquadronSession, member: Address, close: () -> Unit, select: (Address) -> Unit) {
    var result by remember(member, session.endpoints) { mutableStateOf<Discovery?>(null) }
    LaunchedEffect(member, session.endpoints) { result = discover(member, session.endpoints) }
    Page {
        Heading("Squadrons for this key")
        Note("Checks the first ten member positions. Use an address for larger groups.")
        val found = result
        if (found == null) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
            Note("Searching with ${Fmt.shortKey(member.value)}…")
        } else if (found.stop) {
            Message(STOP)
        } else {
            if (found.incomplete) Message("The search couldn’t finish. Try adding by address.")
            if (found.found.isEmpty() && !found.incomplete) Note("No matches found in these positions.")
            for (identity in found.found) {
                val saved = session.saved.firstOrNull { it.address == identity.address }
                Panel {
                    NavRow(saved?.title ?: Fmt.shortKey(identity.address.value),
                        listOfNotNull(identity.thresholdText, saved?.let { if (it.archived) "Archived" else "Saved" })
                            .joinToString(" · "), "s01-discovered-${identity.address.value}") {
                        select(identity.address)
                    }
                }
            }
        }
        OsButton(if (found == null) "Cancel search" else "Back", close, wide = true)
    }
}

@Composable
internal fun SquadronPreview(
    address: Address,
    saved: SavedSquadron?,
    opened: Boolean,
    verify: suspend () -> IdentityRead,
    endpointsKey: Any,
    onSettings: () -> Unit,
    onClose: () -> Unit,
    onOpen: (SquadronIdentity) -> Unit,
) {
    var attempt by remember { mutableStateOf(0) }
    var read by remember(address, endpointsKey, attempt) { mutableStateOf<IdentityRead?>(null) }
    LaunchedEffect(address, endpointsKey, attempt) { read = verify() }
    Page {
        Heading(saved?.title ?: "Check this squadron")
        Panel(Modifier.testTag("s03-preview")) {
            Note("Multisig address")
            KeyText(address.value, full = true)
            when (val result = read) {
                null -> {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note("Checking both providers…")
                }
                is IdentityRead.Verified -> {
                    val identity = result.identity
                    ToneTag(TagTone.Pass, "Two providers agree")
                    Heading(identity.thresholdText)
                    Note("Approval threshold · ${identity.timeLockSeconds} s timelock")
                    Note("Account checked at slot ${identity.slot}")
                    if (identity.authority != null) {
                        ToneTag(TagTone.Review, "Config authority")
                        Note("This key can change the group’s rules.")
                        KeyText(identity.authority.value, full = true)
                    }
                    if (!opened) {
                        val label = when {
                            saved == null -> "Add and open"
                            saved.archived -> "Restore and open"
                            else -> "Open squadron"
                        }
                        OsButton(label, { onOpen(identity) }, Modifier.testTag("s03-preview-add"),
                            tone = ButtonTone.Pass, wide = true)
                    }
                }
                else -> {
                    Message(when (result) {
                        IdentityRead.Mismatch -> STOP
                        IdentityRead.Invalid -> "That address isn’t a valid Squads multisig."
                        else -> "Couldn’t verify this account with both providers."
                    })
                    OsButton("Try again", { attempt++ }, wide = true)
                    if (result != IdentityRead.Invalid) TextButton(onClick = onSettings) { Text("Check endpoints") }
                }
            }
        }
        TextButton(onClick = onClose) { Text(if (opened) "Done" else "Back") }
        val identity = (read as? IdentityRead.Verified)?.identity
        if (identity != null) {
            Panel {
                Note("Vault 0")
                KeyText(identity.vaultZero, full = true)
            }
            Panel {
                Heading("Members")
                for (member in identity.members) KeyText(member.value, full = true)
            }
        }
    }
}
