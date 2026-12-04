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
     * Seed Vault Wallet, the Seeker's own wallet: the preinstalled wallet with that name. A wallet
     * the person installed under the same name is not taken for it.
     */
    val isSeedVaultWallet: Boolean
        get() = preinstalled && label.trim().equals(SEED_VAULT_WALLET, ignoreCase = true)

    companion object {
        const val SEED_VAULT_WALLET = "Seed Vault Wallet"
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
            .distinctBy { it.packageName }
            .map { activity ->
                val app = activity.applicationInfo
                WalletApp(
                    packageName = activity.packageName,
                    label = (app?.loadLabel(packageManager) ?: activity.loadLabel(packageManager)).toString(),
                    preinstalled = app != null && app.flags and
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
