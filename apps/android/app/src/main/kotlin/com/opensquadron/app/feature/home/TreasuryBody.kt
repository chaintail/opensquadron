package com.opensquadron.app.feature.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.assets.Assets
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Receive
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.readableLabel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import opensquadron.chaincore.model.Address

private enum class VaultPicker { Filter, Receive }

@Composable
internal fun TreasuryBody(
    assets: Boolean,
    identity: SquadronIdentity,
    member: Address?,
    reads: TreasuryReads,
    balances: BalanceRead?,
    loading: Boolean,
    now: Long,
    server: String?,
    known: List<Int>,
    selected: Int?,
    onSelect: (Int?) -> Unit,
    nav: ShellNavigator,
    features: List<Feature>,
    refresh: () -> Unit,
) {
    val page = if (assets) "s06" else "s05"
    val verified = balances as? BalanceRead.Verified
    val voter = member != null && member in identity.voters
    var choosing by remember { mutableStateOf<VaultPicker?>(null) }
    var receiving by remember { mutableStateOf<Int?>(null) }
    val choose: @Composable () -> Unit = {
        TextButton(onClick = { choosing = VaultPicker.Filter }, modifier = Modifier.testTag("$page-vault-select")) {
            Text(selected?.let { "Vault $it" } ?: "All known vaults")
            Text(" ▾")
        }
    }
    Page {
        Column(Modifier.fillMaxWidth().testTag(page), verticalArrangement = Arrangement.spacedBy(OsSpacing.lg)) {
            if (assets) {
                Assets(
                    identity, member, reads, verified, selected, known, now, server, loading, nav, features, choose,
                    receive = {
                        val index = selected ?: known.singleOrNull()
                        if (index == null) choosing = VaultPicker.Receive else receiving = index
                    },
                )
            } else {
                Home(identity, member, reads, verified, selected, now, server, loading, nav, features, choose)
            }
            when {
                balances == BalanceRead.Unavailable -> Message(
                    "Couldn’t verify vault balances with both providers.",
                    modifier = Modifier.testTag("$page-error"),
                )
                selected == null && known.size > MAX_AUTO_VAULTS ->
                    Note("Choose one of the ${known.size} known vaults to check its balances.")
                loading -> Note(if (balances == null) "Checking vault balances…" else "Checking token accounts…")
                verified != null && verified.incompleteVaults.isNotEmpty() -> Message(
                    "Token balances may be incomplete for vaults ${verified.incompleteVaults.sorted().joinToString()}.",
                )
            }
            Panel {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        when {
                            voter -> "Voting wallet"
                            member != null && member in identity.members -> "Member wallet"
                            else -> "Watching"
                        },
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    TextButton(onClick = refresh, modifier = Modifier.testTag("$page-refresh")) { Text("Refresh") }
                }
                if (member == null) {
                    NavRow("Connect wallet", null, "$page-connect") { nav.open(ConnectFeature.route) }
                } else {
                    Note("Connected as ${Fmt.shortKey(member.value)}")
                }
                NavRow("Change squadron", Fmt.shortKey(identity.address.value), "$page-change") {
                    nav.open(SquadronsFeature.route)
                }
                if (verified != null) {
                    Note("Balances checked by both providers from slot ${verified.earliestSlot}. The primary index may omit token accounts.")
                }
            }
        }
    }

    choosing?.let { mode ->
        val title = if (mode == VaultPicker.Filter) "Choose vault" else "Receive into vault"
        OsSheet(open = true, onClose = { choosing = null }, label = title, heading = title) {
            fun pick(index: Int) {
                choosing = null
                if (mode == VaultPicker.Receive) receiving = index else onSelect(index)
            }
            if (mode == VaultPicker.Filter) {
                NavRow("All known vaults", "Vault 0 and discovered vaults", "$page-vault-all") {
                    choosing = null
                    onSelect(null)
                }
            }
            for (index in known) {
                val name = reads.projection?.snapshot?.vaults?.find { it.index == index.toLong() }?.name
                    ?.let { readableLabel(it, 40) }?.takeIf { it.isNotBlank() }
                val amount = verified?.items?.find { it.vault == index && it.mint == "SOL" }?.exact
                val hint = Fmt.shortKey(vaultAddress(identity.address, index).value)
                NavRow(
                    listOfNotNull("Vault $index", name).joinToString(" · "),
                    listOfNotNull(hint, amount?.let { "$it SOL" }).joinToString(" · "),
                    "$page-vault-$index",
                ) { pick(index) }
            }
            var input by remember { mutableStateOf("") }
            val index = input.toIntOrNull()?.takeIf { it in 0..255 }
            OutlinedTextField(
                value = input,
                onValueChange = { value -> if (value.length <= 3 && value.all { it in '0'..'9' }) input = value },
                label = { Text("Vault number (0–255)") },
                singleLine = true,
                isError = input.isNotEmpty() && index == null,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { index?.let(::pick) }),
                modifier = Modifier.fillMaxWidth().testTag("$page-vault-number"),
            )
            OsButton(
                "Use vault", { index?.let(::pick) }, Modifier.testTag("$page-vault-use"),
                tone = ButtonTone.Pass, enabled = index != null, wide = true,
            )
        }
    }
    receiving?.let { index ->
        val mainnet = identity.address.takeIf {
            assets && !loading && !reads.stopped && verified != null &&
                verified.checkedMainnetSquadron == it && verified.earliestSlot >= identity.slot &&
                index !in verified.restrictedNative
        }
        Receive(index, vaultAddress(identity.address, index), mainnet) { receiving = null }
    }
}
