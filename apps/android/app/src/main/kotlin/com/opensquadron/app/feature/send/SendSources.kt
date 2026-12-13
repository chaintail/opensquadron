package com.opensquadron.app.feature.send

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.SourceState
import com.opensquadron.app.feature.assets.SourceSummary
import com.opensquadron.app.feature.assets.TokenAccountDetails
import com.opensquadron.app.feature.assets.TokenSources
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText

@Composable
internal fun SelectedSource(source: TokenSources, asset: Holding) {
    if (source.separateRaw.signum() > 0) {
        Note("Total held · ${source.exact(source.total)} ${asset.name}", Modifier.testTag("s07-held"))
        SourceSummary(source, asset.name, "s07-held", canPropose = true, alreadyShowsAvailable = true)
    }
    AccountDisclosure(source, asset, "s07-held", showMint = false)
}

/** Unavailable holdings never appear in the chooser and can’t be applied to a draft. */
@Composable
internal fun UnavailableSources(balances: SendBalances, scope: SendScope) {
    if (balances.missing) Note("Some balances couldn’t be verified. Refresh to try again.", Modifier.testTag("s07-partial"))
    val unavailable = remember(balances, scope) {
        balances.sources.values.filter { it.vault == scope.vault && it.state != SourceState.Available }
    }
    if (unavailable.isEmpty()) return
    var expanded by remember(balances, scope) { mutableStateOf(unavailable.size == 1) }
    var limit by remember(balances, scope) { mutableIntStateOf(10) }
    if (unavailable.size > 1) {
        TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("s07-unavailable")) {
            Text(if (expanded) "Hide unavailable tokens" else "Unavailable tokens · ${unavailable.size}")
        }
    }
    if (!expanded) return
    for (source in unavailable.take(limit)) {
        val item = source.aggregate(scope.vaultIndex)
        val tag = "s07-unavailable-${item.mint}"
        Panel(Modifier.testTag(tag)) {
            Text("${item.exact} ${item.name} unavailable", style = MaterialTheme.typography.titleMedium)
            SourceSummary(source, item.name, tag, canPropose = false)
            AccountDisclosure(source, item, tag, showMint = true)
        }
    }
    if (unavailable.size > limit) TextButton(onClick = { limit += 10 }) { Text("Show more unavailable tokens") }
}

@Composable
private fun AccountDisclosure(source: TokenSources, item: Holding, tag: String, showMint: Boolean) {
    var open by remember(source) { mutableStateOf(false) }
    val title = when {
        open -> "Hide details"
        showMint -> "Mint and accounts"
        else -> "Associated account · ${Fmt.shortKey(requireNotNull(source.associated).value)}"
    }
    TextButton(onClick = { open = !open }, modifier = Modifier.testTag("$tag-details")) { Text(title) }
    if (open) {
        if (showMint) {
            Note(if (item.token2022) "Token-2022 mint" else "Token mint")
            KeyText(item.mint, Modifier.testTag("$tag-mint"), full = true)
        }
        TokenAccountDetails(source, item.name, tag)
    }
}
