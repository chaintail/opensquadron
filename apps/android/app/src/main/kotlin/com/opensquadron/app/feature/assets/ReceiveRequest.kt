package com.opensquadron.app.feature.assets

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.os.PersistableBundle
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.wallet.SOLANA_MAINNET
import opensquadron.chaincore.model.Address

@Composable
internal fun ColumnScope.ReceiveRequest(multisig: Address, index: Int, addressOnly: () -> Unit) {
    val focus = LocalFocusManager.current
    var asset by remember(multisig, index) { mutableStateOf(PaymentAsset.SOL) }
    var text by remember(multisig, index, asset) { mutableStateOf("") }
    var oversized by remember(multisig, index, asset) { mutableStateOf(false) }
    val request = remember(multisig, index, asset, text) {
        VaultRequest.make(multisig, index, asset, text, SOLANA_MAINNET)
    }
    var preview by remember(request) { mutableStateOf(false) }
    Note("Solana Pay · Mainnet")
    if (preview && request != null) {
        RequestCode(request, index)
        TextButton(onClick = { preview = false }, modifier = Modifier.testTag("s06-request-edit")) {
            Text("Edit amount")
        }
    } else {
        Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.SpaceBetween) {
            for (unit in PaymentAsset.entries) {
                FilterChip(selected = unit == asset, onClick = { asset = unit }, label = { Text(unit.name) },
                    modifier = Modifier.testTag("s06-request-${unit.name}"))
            }
        }
        val problem = oversized || (text.isNotEmpty() && request == null)
        OutlinedTextField(
            value = text,
            onValueChange = {
                oversized = it.length > 30
                text = if (oversized) "" else it
            },
            label = { Text("Amount in ${asset.name}") },
            modifier = Modifier.fillMaxWidth().testTag("s06-request-amount"),
            isError = problem,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
            singleLine = true,
        )
        if (problem) {
            Message("Enter a positive amount within range using up to ${asset.decimals} decimal places.",
                modifier = Modifier.testTag("s06-request-error"))
        }
        RequestMint(asset)
        OsButton("Show payment request", {
            focus.clearFocus()
            preview = true
        }, Modifier.testTag("s06-request-show"), enabled = request != null && !problem,
            wide = true, tone = ButtonTone.Pass)
    }
    TextButton(onClick = addressOnly, modifier = Modifier.testTag("s06-request-back")) { Text("Address only") }
}

@Composable
private fun RequestMint(asset: PaymentAsset) {
    if (asset != PaymentAsset.SOL) {
        Note("${asset.name} mint")
        KeyText(asset.mint, Modifier.testTag("s06-request-mint"), full = true)
    }
}

internal fun VaultRequest.shareIntent(): Intent =
    Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, uri)

@Composable
private fun ColumnScope.RequestCode(request: VaultRequest, index: Int) {
    val context = LocalContext.current
    val amount = "${request.amount.exact} ${request.asset.name}"
    val image = remember(request) {
        Bitmap.createBitmap(requestPixels(request), QR_SIDE, QR_SIDE, Bitmap.Config.ARGB_8888).asImageBitmap()
    }
    Text(amount, Modifier.testTag("s06-request-total"), style = MaterialTheme.typography.headlineSmall)
    Image(image, "Request $amount for vault $index",
        Modifier.align(Alignment.CenterHorizontally).fillMaxWidth(0.82f).testTag("s06-request-qr"),
        filterQuality = FilterQuality.None)
    Note("Receiving vault")
    KeyText(request.vault.value, Modifier.testTag("s06-request-owner"), full = true)
    RequestMint(request.asset)
    var status by remember(request) { mutableStateOf<String?>(null) }
    OsButton("Share request", {
        status = try {
            context.startActivity(Intent.createChooser(request.shareIntent(), "Share payment request"))
            null
        } catch (_: RuntimeException) {
            "Can’t open sharing. Copy the request instead."
        }
    }, Modifier.testTag("s06-request-share"), wide = true, tone = ButtonTone.Pass)
    OsButton("Copy request", {
        status = try {
            val clip = ClipData.newPlainText("Solana Pay", request.uri)
            clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
            requireNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
            "Request copied"
        } catch (_: RuntimeException) {
            "Couldn’t copy the request."
        }
    }, Modifier.testTag("s06-request-copy"), wide = true)
    status?.let { Note(it, Modifier.testTag("s06-request-status")) }
}
