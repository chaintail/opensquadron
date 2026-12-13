package com.opensquadron.app.shell

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.AppLockGate
import com.opensquadron.app.feature.notifications.MemberAlertLifecycle
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.ComponentActivityWalletLauncher
import com.opensquadron.app.wallet.MwaWalletTransport

class ShellActivity : ComponentActivity() {
    private var walletLauncher: ComponentActivityWalletLauncher? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Restored state already contains any waiting destination. Never replay a consumed VIEW.
        setIntent(if (savedInstanceState == null) navigationIntent(this, intent) else launcherIntent(intent))
        // Register the wallet activity result launcher before STARTED, as AndroidX requires.
        walletLauncher = ComponentActivityWalletLauncher(this).also(MwaWalletTransport.Main::attach)
        setContent {
            OsTheme {
                AppLockGate(lock = AppLock.Main) {
                    MemberAlertLifecycle()
                    Shell(features = ShellRegistry.features, webHost = BuildConfig.WEB_HOST)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        val normalized = navigationIntent(this, intent)
        setIntent(normalized)
        super.onNewIntent(normalized)
    }

    override fun onDestroy() {
        walletLauncher?.let(MwaWalletTransport.Main::detach)
        walletLauncher = null
        super.onDestroy()
    }
}
