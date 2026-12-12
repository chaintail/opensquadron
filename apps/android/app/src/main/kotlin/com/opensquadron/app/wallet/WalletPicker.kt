package com.opensquadron.app.wallet

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.net.Uri
import android.os.Build

/** One installed app that answers Mobile Wallet Adapter. */
data class WalletApp(
    val packageName: String,
    val label: String,
    /** Shipped with the phone's system image (or an update to such an app). */
    val preinstalled: Boolean,
) {
    /**
     * Recognition for ordering only. A similar label, a sideload, or another system app does
     * not qualify. No wallet or device identity is trusted for authorizing transactions.
     */
    val isSeedVaultWallet: Boolean
        get() = preinstalled && packageName == SEED_VAULT_PACKAGE &&
            label.trim().equals(SEED_VAULT_WALLET, ignoreCase = true)

    companion object {
        const val SEED_VAULT_WALLET = "Seed Vault Wallet"
        const val SEED_VAULT_PACKAGE = "com.solanamobile.wallet"
    }
}

/**
 * Lists the installed wallets for the connect screen: Seed Vault Wallet first, then other
 * preinstalled wallets, then the rest by name. The manifest's `<queries>` entry for the
 * `solana-wallet` scheme makes them visible on Android 11 and later.
 */
object WalletPicker {
    /** The association uri every Mobile Wallet Adapter wallet answers. */
    const val ASSOCIATION_URI = "solana-wallet:/v1/associate/local"

    fun associationIntent(): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(ASSOCIATION_URI)).addCategory(Intent.CATEGORY_BROWSABLE)

    /** The installed wallets in picker order. */
    fun installed(packageManager: PackageManager): List<WalletApp> {
        val intent = associationIntent()
        val found: List<ResolveInfo> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            packageManager.queryIntentActivities(intent, 0)
        }
        val wallets = found
            .mapNotNull { it.activityInfo }
            .filter { activity ->
                val app = activity.applicationInfo
                app != null && app.enabled && activity.enabled && activity.exported &&
                    !activity.packageName.isNullOrBlank() && app.packageName == activity.packageName &&
                    app.flags and ApplicationInfo.FLAG_SUSPENDED == 0
            }
            .distinctBy { it.packageName }
            .mapNotNull { activity ->
                val app = activity.applicationInfo ?: return@mapNotNull null
                WalletApp(
                    packageName = activity.packageName,
                    label = runCatching { app.loadLabel(packageManager).toString() }.getOrDefault(activity.packageName),
                    preinstalled = app.flags and
                        (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0,
                )
            }
        return order(wallets)
    }

    /** Picker order: Seed Vault Wallet, other preinstalled wallets, then by name and package. */
    fun order(wallets: List<WalletApp>): List<WalletApp> = wallets.sortedWith(
        compareBy<WalletApp>(
            { !it.isSeedVaultWallet },
            { !it.preinstalled },
            { it.label.lowercase() },
            { it.packageName },
        ),
    )
}
