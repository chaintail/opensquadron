package com.opensquadron.app.feature.assets

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.send.spendable
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.ui.kit.KeyText
import opensquadron.chaincore.model.Address

internal fun BalanceRead.Verified.sourceFor(item: Holding, vault: Address): TokenSources? =
    sources[item]?.takeIf {
        it.vault == vault && it.aggregate(item.vault) == item &&
            it.associated == associatedKey(item.mint, it.program, vault)
    }

/** This controls only navigation. The Send screen checks the current member, program and
 * associated address again and resolves balances independently of this screen. */
internal fun BalanceRead.Verified.canOpenSend(identity: SquadronIdentity, member: Address?, index: Int): Boolean {
    if (member == null || member !in identity.members || member !in identity.initiators ||
        identity.address != checkedMainnetSquadron || earliestSlot < identity.slot || index in restrictedNative
    ) return false
    val vault = vaultAddress(identity.address, index)
    val amounts = items.filter { it.vault == index }
    if (amounts.singleOrNull { it.mint == "SOL" } == null || amounts.distinctBy { it.mint }.size != amounts.size) return false
    return amounts.any { item ->
        if (item.mint == "SOL") item.decimals == 9 && !item.frozen && !item.token2022 && spendable(item).signum() > 0
        else sourceFor(item, vault)?.state == SourceState.Available
    }
}

@Composable
internal fun SourceSummary(
    source: TokenSources, unit: String, tag: String, canPropose: Boolean, alreadyShowsAvailable: Boolean = false,
) {
    val other = source.separateRaw.signum() > 0
    val ata = source.source
    if (ata != null && !source.invalid && (other || source.state != SourceState.Available) && !alreadyShowsAvailable) {
        val label = if (canPropose && source.state == SourceState.Available) "Available in associated account"
            else "Associated account"
        val frozen = if (ata.frozen && source.state != SourceState.Frozen) " · Frozen" else ""
        Note("$label · ${source.exact(ata.raw)} $unit$frozen", Modifier.testTag("$tag-associated"))
    }
    if (other) {
        Note("Separate accounts · ${source.exact(source.separateRaw)} $unit", Modifier.testTag("$tag-separate"))
        if (source.frozenSeparate.signum() > 0) {
            Note("${source.exact(source.frozenSeparate)} $unit frozen in separate accounts", Modifier.testTag("$tag-frozen"))
        }
    }
    source.reason()?.let { Note(it, Modifier.testTag("$tag-limit")) }
}

@Composable
internal fun TokenAccountDetails(source: TokenSources, unit: String, tag: String) {
    val associated = source.associated
    if (associated != null) {
        Note(if (source.source != null && !source.invalid) "Associated account" else "Expected associated address")
        KeyText(associated.value, Modifier.testTag("$tag-source"), full = true)
    }
    var limit by remember(source) { mutableIntStateOf(10) }
    source.separate.take(limit).forEachIndexed { i, row ->
        val state = if (row.frozen) " · Frozen" else ""
        Note("Separate account ${i + 1} · ${source.exact(row.raw)} $unit$state")
        KeyText(row.address.value, Modifier.testTag("$tag-other-$i"), full = true)
    }
    if (source.separate.size > limit) TextButton(onClick = { limit += 10 }) { Text("Show more accounts") }
}
