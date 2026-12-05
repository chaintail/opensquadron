package com.opensquadron.app.ui.kit

import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily

/** Standard motion timings and easing shared across kit controls. */
internal object KitMotion {
    const val FAST_MS = 150
    const val HIGHLIGHT_MS = 1000
    const val HOLD_MS = 1150
    const val HOLD_LONG_MS = 2300
    const val HOLD_RELEASE_MS = 250

    val EaseOut = CubicBezierEasing(0.2f, 0f, 0f, 1f)
}

/** Applies tabular figures so changing numbers and amounts stay aligned. */
internal fun TextStyle.tabular(): TextStyle = copy(fontFeatureSettings = "tnum")

/** Applies the platform monospace family for keys, addresses, hashes and identifiers. */
internal fun TextStyle.mono(): TextStyle = copy(fontFamily = FontFamily.Monospace)

/**
 * True when the system "Remove animations" setting is on. The hold fill still runs on the frame
 * clock because the hold duration is the safety mechanism.
 */
@Composable
fun rememberReduceMotion(): Boolean {
    val resolver = LocalContext.current.contentResolver
    return remember(resolver) {
        Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
}
