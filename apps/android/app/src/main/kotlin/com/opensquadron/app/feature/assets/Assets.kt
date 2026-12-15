package com.opensquadron.app.feature.assets

import com.opensquadron.app.ui.kit.CoinGeckoCredit
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.home.TreasuryReads
import com.opensquadron.app.feature.home.freshForMs
import com.opensquadron.app.feature.home.isOld
import com.opensquadron.app.feature.home.projection
import com.opensquadron.app.feature.home.usd
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.readableLabel
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.routeTo
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet
import com.opensquadron.app.ui.kit.Rounding
import com.opensquadron.app.ui.kit.SettlementChip
import com.opensquadron.app.ui.kit.SignStyle
import com.opensquadron.app.ui.kit.SourceChip
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronOverview

private const val PAGE_SIZE = 20
internal const val QR_SIDE = 512

/** The payload is a raw Solana vault address. A squadron invitation is a different QR format. */
internal fun receivePixels(address: Address): IntArray = payloadPixels(address.value)
internal fun requestPixels(request: VaultRequest): IntArray = payloadPixels(request.uri)

private fun payloadPixels(payload: String): IntArray {
    val matrix = QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, QR_SIDE, QR_SIDE)
    return IntArray(QR_SIDE * QR_SIDE) { i -> if (matrix[i % QR_SIDE, i / QR_SIDE]) Color.BLACK else Color.WHITE }
}

@Composable
internal fun Receive(index: Int, address: Address, mainnetMultisig: Address? = null, close: () -> Unit) {
    val verified = remember(mainnetMultisig, index, address) {
        mainnetMultisig?.takeIf { index in 0..255 && address == vaultAddress(it, index) }
    }
    var requesting by remember(verified, index, address) { mutableStateOf(false) }
    val title = if (requesting) "Request for vault $index" else "Vault $index address"
    OsSheet(open = true, onClose = close, label = "Receive", heading = title) {
        if (requesting && verified != null) {
            ReceiveRequest(verified, index) { requesting = false }
        } else {
            ReceiveAddress(index, address)
            if (verified != null) {
                TextButton(onClick = { requesting = true }, modifier = Modifier.testTag("s06-request-start")) {
                    Text("Request an amount")
                }
            }
        }
    }
}

@Composable
private fun ColumnScope.ReceiveAddress(index: Int, address: Address) {
    val context = LocalContext.current
    var failed by remember(address) { mutableStateOf(false) }
    val image = remember(address) {
        Bitmap.createBitmap(receivePixels(address), QR_SIDE, QR_SIDE, Bitmap.Config.ARGB_8888).asImageBitmap()
    }
    Image(
        image, "QR code for vault $index",
        Modifier.align(Alignment.CenterHorizontally).fillMaxWidth(0.68f).testTag("s06-receive-qr"),
    )
    KeyText(address.value, Modifier.testTag("s06-receive-copy"), full = true)
    Note("Send only Solana assets to this address.")
    OsButton("Share address", {
        val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, address.value)
        try {
            context.startActivity(Intent.createChooser(intent, "Share address"))
        } catch (_: ActivityNotFoundException) {
            failed = true
        }
    }, wide = true, tone = ButtonTone.Pass)
    if (failed) Message("No app can share this address. Copy it instead.")
}

@Composable
internal fun Assets(
    identity: SquadronIdentity,
    member: Address?,
    reads: TreasuryReads,
    verified: BalanceRead.Verified?,
    selected: Int?,
    known: List<Int>,
    now: Long,
    server: String?,
    loading: Boolean,
    nav: ShellNavigator,
    features: List<Feature>,
    choose: @Composable () -> Unit,
    receive: () -> Unit,
) {
    if (verified?.checkedMainnetSquadron != null && (verified.checkedMainnetSquadron != identity.address ||
            verified.earliestSlot < identity.slot || verified.items.any { selected != null && selected != it.vault })) {
        Message("The vault selection changed. Refresh balances.")
        return
    }
    val items = verified?.items.orEmpty().filter { it.raw != "0" && (selected == null || selected == it.vault) }
    val mayPropose = !loading && member != null && member in identity.members && member in identity.initiators &&
        verified != null && verified.checkedMainnetSquadron == identity.address && verified.earliestSlot >= identity.slot
    val model = reads.projection
    val values = items.mapNotNull { it.usd(model, now) }
    val total = if (items.isNotEmpty() && values.size == items.size && verified?.incompleteVaults?.isEmpty() == true) {
        Fmt.sumExact(values)
    } else null
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Note(if (member != null && member in identity.members) "Member · ${Fmt.shortKey(member.value)}" else "Watching",
            Modifier.weight(1f))
        choose()
    }
    val send = features.singleOrNull { it.route == "send/{multisig}/{vault}" }
    val index = selected ?: known.singleOrNull()
    val canSend = remember(verified, identity, member, index, loading) {
        mayPropose && index != null && verified?.canOpenSend(identity, member, index) == true
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        OsButton("Receive", receive, Modifier.weight(1f).testTag("s06-receive"), tone = ButtonTone.Pass)
        if (send != null && index != null && canSend) {
            OsButton("Send", {
                nav.open(send.routeTo("multisig" to identity.address.value, "vault" to index.toString()))
            }, Modifier.weight(1f).testTag("s06-send"))
        }
    }
    if (verified != null) {
        if (items.isEmpty() && !loading && verified.incompleteVaults.isEmpty()) {
            Panel(Modifier.testTag("s06-empty")) {
                Heading("No balances found")
                Note("Receive assets with the vault address.")
            }
        }
        if (items.isNotEmpty()) {
            Heading("In vaults")
            var limit by remember { mutableStateOf(PAGE_SIZE) }
            val sorted = items.sortedWith { a, b ->
                Fmt.compareExact(b.usd(model, now) ?: "0", a.usd(model, now) ?: "0")
            }
            for (item in sorted.take(limit)) {
                val checked = remember(verified, identity.address, item) {
                    if (item.mint == "SOL") null else verified.sourceFor(item, vaultAddress(identity.address, item.vault))
                }
                val eligible = mayPropose && item.vault !in verified.restrictedNative
                HoldingRow(item, model, total, now, checked, eligible, item.vault in verified.restrictedNative)
            }
            if (items.size > limit) OsButton("Show more assets", { limit += PAGE_SIZE }, wide = true)
            if (total != null) {
                Text("Vault total · ${Fmt.usd(total, Rounding.HalfEven)}", style = MaterialTheme.typography.titleLarge)
            }
            if (model != null) {
                Note("Prices from $server · ${Fmt.clock(model.observedAt, now)}")
                if (items.any { it.projection(model)?.price?.source == opensquadron.chaincore.model.Source.V_coingecko }) {
                    CoinGeckoCredit()
                }
            }
            else if (server != null && reads.overview != null) Note("Portfolio prices unavailable")
        }
    }
    if (server != null) {
        val owners = (selected?.let { listOf(it) } ?: known).associateBy { vaultAddress(identity.address, it) }
        when (val result = reads.positions) {
            null -> Note("Checking positions…")
            is RepositoryResult.Success -> {
                val positions = result.value.filter { it.owner in owners }
                if (positions.isNotEmpty()) {
                    Heading("At venues")
                    for (p in positions) {
                        val venue = p.venue.name.removePrefix("V_")
                        val side = p.side.name.removePrefix("V_")
                        Panel(Modifier.testTag("s06-venue-$venue")) {
                            Text(
                                "${venue.replaceFirstChar { it.uppercase() }} · Vault ${owners.getValue(p.owner)}",
                                style = MaterialTheme.typography.titleMedium,
                            )
                            Note("${p.sizeBase.value} ${readableLabel(p.symbol, 20)} $side")
                            p.equityUsd?.let { Text("Equity · ${Fmt.usd(it.value, Rounding.HalfEven)}") }
                            Text("Unrealized PnL · ${Fmt.usd(p.unrealizedPnlUsd.value, Rounding.HalfEven, SignStyle.Always)}")
                            p.pending?.let { SettlementChip(it.state) }
                            KeyText(p.account.value)
                        }
                    }
                    reads.positionsAt?.let { Note("$server · Fetched ${Fmt.clock(it, now)}") }
                }
                if (selected == null && positions.size != result.value.size) {
                    Message("Some positions couldn’t be matched to a known vault.")
                }
            }
            else -> Note("Venue positions unavailable")
        }
    }
}

@Composable
private fun HoldingRow(
    item: Holding, model: SquadronOverview?, total: String?, now: Long, source: TokenSources?,
    mayPropose: Boolean, restrictedNative: Boolean,
) {
    val tag = "s06-row-${item.mint}"
    val usd = item.usd(model, now)
    val price = item.projection(model)?.price
    var detail by remember(item, source, mayPropose) { mutableStateOf(false) }
    Panel(Modifier.testTag(tag)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(item.name, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            Text(usd?.let { Fmt.usd(it, Rounding.HalfEven) } ?: "—", Modifier.testTag("$tag-value"))
        }
        Text("${item.exact} ${item.name}", Modifier.testTag("$tag-amount"),
            style = MaterialTheme.typography.bodyLarge.copy(fontFeatureSettings = "tnum"))
        val share = if (usd != null && total != null) " · " + Fmt.percent(Fmt.shareOf(usd, total), 1, Rounding.HalfEven) else ""
        Note("Vault ${item.vault}$share")
        if (item.mint == "SOL" && restrictedNative) Note("Send can’t use this vault’s system account.")
        if (source != null) SourceSummary(source, item.name, tag, mayPropose)
        else if (item.frozen) Message("Includes frozen tokens")
        if (item.token2022) Note("Token-2022 · Base amount")
        if (price == null) {
            Note("No price", Modifier.testTag("$tag-price"))
        } else {
            if (usd != null) {
                val amount = price.value.value
                val display = if (Fmt.compareExact(amount, "0.01") < 0) "$" + amount else Fmt.usd(amount, Rounding.HalfEven)
                Note("$display each", Modifier.testTag("$tag-price"))
            } else {
                Note("No current price", Modifier.testTag("$tag-price"))
            }
            SourceChip(
                price.source.name.removePrefix("V_"), price.observedAt, now, price.freshForMs(),
                sourceAtMs = price.sourceAt, stale = price.isOld(now) || usd == null,
            )
        }
        if (item.mint != "SOL") {
            TextButton(onClick = { detail = !detail }, modifier = Modifier.testTag("$tag-details")) {
                Text(if (detail) "Hide details" else "Mint and accounts")
            }
            if (detail) {
                Note(if (item.token2022) "Token-2022 mint" else "Token mint")
                KeyText(item.mint, Modifier.testTag("$tag-mint"), full = true)
                if (source != null) TokenAccountDetails(source, item.name, tag)
            }
        }
    }
}
