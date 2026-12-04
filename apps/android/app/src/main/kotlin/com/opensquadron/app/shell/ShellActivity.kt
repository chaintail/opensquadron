package com.opensquadron.app.shell

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.graphics.toArgb
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.AppLockGate
import com.opensquadron.app.push.PushIntents
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.wallet.ComponentActivityWalletLauncher
import com.opensquadron.app.wallet.MwaWalletTransport
import opensquadron.ui.tokens.OsColor

class ShellActivity : ComponentActivity() {
    private var walletLauncher: ComponentActivityWalletLauncher? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        // One day palette: dark system bar icons on paper, drawn edge to edge.
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        // A notification tap (including a background push tray tap) or an https link reaches the
        // navigation graph as the canonical opensquadron:// view intent (task A-12).
        PushIntents.normalizeForNavigation(intent)?.let { setIntent(it) }
        // Register the wallet activity result launcher before STARTED, as AndroidX requires.
        walletLauncher = ComponentActivityWalletLauncher(this).also(MwaWalletTransport.Main::attach)
        window.decorView.setBackgroundColor(OsColor.Surface.base.toArgb())
        setContent {
            OsTheme {
                AppLockGate(lock = AppLock.Main) {
                    Shell(features = ShellRegistry.features, webHost = BuildConfig.WEB_HOST)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        val normalized = PushIntents.normalizeForNavigation(intent) ?: intent
        setIntent(normalized)
        super.onNewIntent(normalized)
    }

    override fun onDestroy() {
        walletLauncher?.let(MwaWalletTransport.Main::detach)
        walletLauncher = null
        super.onDestroy()
    }
}
