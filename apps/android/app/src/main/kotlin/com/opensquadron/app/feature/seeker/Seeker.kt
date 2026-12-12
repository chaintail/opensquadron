package com.opensquadron.app.feature.seeker

import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletApp
import com.opensquadron.app.wallet.WalletPicker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A presentation hint, never an attestation or permission to sign. */
internal fun seekerPhone(model: String = Build.MODEL, maker: String = Build.MANUFACTURER): Boolean =
    model.trim().equals("Seeker", ignoreCase = true) &&
        maker.trim().lowercase() in setOf("solana mobile", "solana mobile inc", "solana mobile inc.")

internal data class WalletList(val apps: List<WalletApp>, val failed: Boolean = false) {
    val seedWallet: WalletApp? get() = apps.singleOrNull { it.isSeedVaultWallet }
}

internal suspend fun installedWallets(context: Context): WalletList = withContext(Dispatchers.IO) {
    try {
        WalletList(WalletPicker.installed(context.packageManager))
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: RuntimeException) {
        WalletList(emptyList(), failed = true)
    }
}

/** Re-read when returning from system settings or wallet setup, including a failed initial scan. */
@Composable
internal fun rememberWalletList(refresh: Int): WalletList? {
    val app = LocalContext.current.applicationContext
    val activity = LocalActivity.current as? ComponentActivity
    var foreground by remember(activity) { mutableStateOf(0) }
    var result by remember(app) { mutableStateOf<WalletList?>(null) }
    DisposableEffect(activity) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) foreground++
        }
        activity?.lifecycle?.addObserver(observer)
        onDispose { activity?.lifecycle?.removeObserver(observer) }
    }
    LaunchedEffect(app, refresh, foreground) { result = installedWallets(app) }
    return result
}

internal enum class SeekerHelp {
    Setup, Choose, Unavailable, SignOnlyMissing, VersionMissing, Connected,
}

/** Never recommend switching away from a different wallet the person chose. */
internal fun seekerHelp(phone: Boolean, list: WalletList?, connected: Authorization?): SeekerHelp? {
    if (!phone || list == null || list.failed) return null
    if (connected == null) return if (list.seedWallet == null) SeekerHelp.Setup else SeekerHelp.Choose
    if (connected.walletPackage != WalletApp.SEED_VAULT_PACKAGE) return null
    if (list.seedWallet == null) return SeekerHelp.Unavailable
    val caps = connected.capabilities
    return when {
        !caps.signTransactions -> SeekerHelp.SignOnlyMissing
        caps.versions.isNotEmpty() && TxVersion.V0 !in caps.versions -> SeekerHelp.VersionMissing
        else -> SeekerHelp.Connected
    }
}

@Composable
internal fun SeekerMark() = ToneTag(TagTone.You, "Seeker", Modifier.testTag("seeker-mark"), glyph = null)

@Composable
internal fun SeekerSetup(state: SeekerHelp, refresh: () -> Unit) {
    val context = LocalContext.current
    var expanded by remember(state) { mutableStateOf(state == SeekerHelp.Setup) }
    var cannotOpen by remember(state) { mutableStateOf(false) }
    Panel(Modifier.testTag("seeker-setup")) {
        if (state != SeekerHelp.Choose) SeekerMark()
        val title = when (state) {
            SeekerHelp.Setup, SeekerHelp.Choose -> "Set up Seed Vault"
            SeekerHelp.Unavailable -> "Wallet unavailable"
            SeekerHelp.SignOnlyMissing -> "Check signing support"
            SeekerHelp.VersionMissing -> "Limited transaction support"
            SeekerHelp.Connected -> "Using Seed Vault Wallet"
        }
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
        val note = when (state) {
            SeekerHelp.Setup -> "This phone hasn’t offered Seed Vault Wallet to OpenSquadron."
            SeekerHelp.Choose -> "Choose the account you use for your squadron when the wallet opens."
            SeekerHelp.Unavailable -> "Your key is saved here, but Seed Vault Wallet isn’t available. Open Wallet, then check again or switch wallets."
            SeekerHelp.SignOnlyMissing -> "This wallet didn’t offer signing without sending at the last connection. Update and reconnect, or switch wallets to approve or execute."
            SeekerHelp.VersionMissing -> "This wallet didn’t list version 0 transactions at the last connection. Update and reconnect before using them."
            SeekerHelp.Connected -> "Compare the key above with the account in Wallet. OpenSquadron checks signing support again for each request."
        }
        Note(note, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        if (state == SeekerHelp.Unavailable) {
            OsButton("Check again", refresh, Modifier.testTag("seeker-refresh"), wide = true)
        }
        if (state == SeekerHelp.Choose || state == SeekerHelp.Setup) {
            if (expanded) {
                Note("1. Open Settings on this phone and choose Seed Vault.")
                Note("2. Finish setup there, then open the Wallet app.")
                Note("3. Return here and choose Seed Vault Wallet. Keep your recovery phrase private.")
                OsButton("Open phone settings", {
                    try {
                        context.startActivity(Intent(Settings.ACTION_SETTINGS))
                        cannotOpen = false
                    } catch (_: RuntimeException) {
                        cannotOpen = true
                    }
                }, Modifier.testTag("seeker-settings"), tone = ButtonTone.Secondary, wide = true)
                if (cannotOpen) Message("Open Settings from your phone’s home screen.")
                TextButton(onClick = refresh, modifier = Modifier.testTag("seeker-refresh")) { Text("Check for wallet") }
            }
            if (state == SeekerHelp.Choose) {
                TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("seeker-steps")) {
                    Text(if (expanded) "Hide setup steps" else "Show setup steps")
                }
            }
        }
    }
}
