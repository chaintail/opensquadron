package com.opensquadron.app.feature.dapps

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot

internal val siteShortcuts = listOf(
    "Jupiter" to "https://jup.ag",
    "Orca" to "https://www.orca.so",
    "Kamino" to "https://kamino.com",
)

@Composable
internal fun AppsLauncher(
    squad: SquadronSnapshot?,
    vault: BrowserVault?,
    member: Address?,
    problem: BrowserIssue?,
    pick: (BrowserVault) -> Unit,
    settings: () -> Unit,
    connect: () -> Unit,
    refresh: () -> Unit,
    swap: (() -> Unit)? = null,
    outcomes: @Composable () -> Unit = {},
    open: (BrowserAddress, BrowserVault) -> Unit,
) {
    val keyboard = LocalSoftwareKeyboardController.current
    var typed by remember { mutableStateOf("") }
    var invalid by remember { mutableStateOf(false) }
    var picker by remember { mutableStateOf(false) }
    val choices = remember(squad) {
        if (squad == null) emptyList() else BrowserVault.available(squad, squad.multisig)
    }
    val ready = vault != null && vault in choices && problem == null
    val canPropose = squad?.members?.singleOrNull { it.key == member }?.initiate == true

    fun go(input: String) {
        if (!ready || vault == null) return
        val site = BrowserAddress.parse(input, typed = true)
        invalid = site == null
        if (site != null) {
            keyboard?.hide()
            open(site, vault)
        }
    }

    Page {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Apps", Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall)
            TextButton(onClick = refresh, enabled = problem != null || squad != null) { Text("Refresh") }
        }
        when {
            problem != null -> {
                Message(problem.description)
                OsButton("Check RPC settings", settings, wide = true)
            }
            !ready || vault == null -> {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("Verifying the squadron and vault on both RPCs…")
            }
            else -> Panel {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Vault ${vault.index}", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                    if (choices.size > 1) {
                        TextButton(onClick = { picker = true }, modifier = Modifier.testTag("apps-vault-switch")) {
                            Text("Change vault")
                        }
                    }
                }
                KeyText(vault.address.value, Modifier.testTag("apps-vault"), full = true)
                ToneTag(if (canPropose) TagTone.You else TagTone.Muted,
                    if (canPropose) "Can propose" else "View only")
                if (!canPropose) {
                    Note("You can share this public address. A member with proposal permission can propose transfers or swaps.")
                    OsButton(if (member == null) "Connect wallet" else "Switch wallet", connect, wide = true)
                }
            }
        }
        if (ready) outcomes()
        Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            OutlinedTextField(
                value = typed,
                onValueChange = { typed = it.take(2049); invalid = false },
                label = { Text("Website address") },
                placeholder = { Text("https://") },
                singleLine = true,
                isError = invalid,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(onGo = { go(typed) }),
                modifier = Modifier.fillMaxWidth().testTag("apps-url"),
            )
            if (invalid) Note(BrowserIssue.Website.description)
            OsButton("Open website", { go(typed) }, Modifier.testTag("apps-open"),
                enabled = ready && typed.isNotBlank(), tone = ButtonTone.Primary, wide = true)
        }
        if (swap != null && ready) Panel {
            Heading("Swap from the vault")
            Note("Get a Jupiter quote here without connecting a website.")
            OsButton("Open Swap", swap, Modifier.testTag("apps-native-swap"), wide = true)
        }
        Panel {
            Heading("Shortcuts")
            siteShortcuts.forEachIndexed { i, (name, address) ->
                if (i != 0) HorizontalDivider()
                val host = address.removePrefix("https://")
                Row(
                    Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget)
                        .testTag("apps-site-$host").clickable(enabled = ready, role = Role.Button) { go(address) },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(OsSpacing.md),
                ) {
                    Surface(
                        color = MaterialTheme.colorScheme.primaryContainer,
                        contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                        shape = MaterialTheme.shapes.large,
                    ) {
                        Box(Modifier.size(OsSpacing.touchTarget), contentAlignment = Alignment.Center) {
                            Text(name.take(1), style = MaterialTheme.typography.titleLarge)
                        }
                    }
                    Column(Modifier.weight(1f)) {
                        Text(name, style = MaterialTheme.typography.titleMedium)
                        Note(host)
                    }
                    KitGlyph(Glyph.Right)
                }
            }
        }
        Note("These are third-party sites. Connect only after checking the address. Never enter your recovery phrase.")
        Note("You can review unsigned SOL or token transfers and supported Jupiter swaps here. Approvals and execution are separate. Sites that need a direct wallet signature won’t work.")
    }
    if (picker && ready) {
        OsSheet(open = true, onClose = { picker = false }, label = "Choose vault", title = "Choose vault") {
            choices.forEach {
                NavRow("Vault ${it.index}", Fmt.shortKey(it.address.value), "apps-pick-${it.index}") {
                    pick(it)
                    picker = false
                }
            }
        }
    }
}
