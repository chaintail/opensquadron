package com.opensquadron.app.feature.proposals

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.PublicLinkQr
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.Glyph
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.OsSheet

/** No proposal contents, account labels, RPC details, wallet state or action go to another app. */
@Composable
internal fun ProposalShare(link: AppLink.Proposal, close: () -> Unit) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val context = LocalContext.current
    val uri = remember(link) { link.httpsUri() }
    var copied by remember(link) { mutableStateOf(false) }
    var problem by remember(link) { mutableStateOf<String?>(null) }

    OsSheet(open = true, onClose = close, label = "Share proposal", title = "Share proposal") {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
            Heading("Proposal #${link.index.value}")
            Note("Anyone with this link can look up the public squadron address and proposal. It grants no permissions.")
            PublicLinkQr(link, "QR code for proposal #${link.index.value}",
                Modifier.align(Alignment.CenterHorizontally).widthIn(max = 224.dp).testTag("share-qr"))
            Text(uri, Modifier.testTag("share-url"), style = MaterialTheme.typography.bodyMedium)
            OsButton("Share link", {
                if (AppLock.Main.state.value != LockState.Locked) {
                    problem = try {
                        context.startActivity(Intent.createChooser(AppLinks.shareIntent(link), null))
                        null
                    } catch (_: RuntimeException) {
                        "Sharing is unavailable. Copy the link instead."
                    }
                }
            }, Modifier.testTag("share-send"), tone = ButtonTone.Pass, wide = true)
            OsButton(if (copied) "Copied" else "Copy link", {
                if (AppLock.Main.state.value != LockState.Locked) {
                    copied = try {
                        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        clipboard.setPrimaryClip(ClipData.newPlainText("Proposal link", uri))
                        true
                    } catch (_: RuntimeException) {
                        false
                    }
                    problem = if (copied) null else "Can’t copy this link. Try sharing or scanning the QR code."
                }
            }, Modifier.testTag("share-copy").semantics { liveRegion = LiveRegionMode.Polite },
                wide = true, glyph = if (copied) Glyph.Check else Glyph.Copy)
            problem?.let { Message(it) }
        }
    }
}
