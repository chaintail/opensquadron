package opensquadron.shell

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.graphics.toArgb
import opensquadron.app.BuildConfig
import opensquadron.shell.generated.ShellRegistry
import opensquadron.shell.theme.OsTheme
import opensquadron.ui.tokens.OsColor

class ShellActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // One day palette: dark system bar icons on paper, drawn edge to edge.
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        window.decorView.setBackgroundColor(OsColor.Surface.base.toArgb())
        setContent {
            OsTheme {
                Shell(features = ShellRegistry.features, webHost = BuildConfig.WEB_HOST)
            }
        }
    }
}
