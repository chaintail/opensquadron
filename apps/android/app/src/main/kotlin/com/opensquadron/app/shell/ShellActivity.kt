package com.opensquadron.app.shell

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.AppLockGate
import com.opensquadron.app.push.PushIntents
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
        // Hold member taps for verification after unlock, before navigation can use any extras.
        PushIntents.forActivity(this, intent)?.let { setIntent(it) }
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
        val normalized = PushIntents.forActivity(this, intent) ?: intent
        setIntent(normalized)
        super.onNewIntent(normalized)
    }

    override fun onDestroy() {
        walletLauncher?.let(MwaWalletTransport.Main::detach)
        walletLauncher = null
        super.onDestroy()
    }
}
