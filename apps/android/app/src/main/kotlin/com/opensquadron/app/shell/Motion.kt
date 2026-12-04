package com.opensquadron.app.shell

import android.provider.Settings
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import com.opensquadron.app.shell.theme.OsSpacing

private const val FADE_LEADS_MS = 40
private const val FADE_IN_MS = 220
private const val SLIDE_IN_MS = 280
private const val FADE_OUT_MS = 150
private const val SLIDE_OUT_MS = 220

private val StandardEasing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

/**
 * Screen transitions. Tab switches do not move. A pushed screen fades in, then slides 12 dp from
 * the trailing side; going back reverses it, shorter. With reduce motion on, slides become fades.
 */
internal class ShellMotion(
    private val slidePx: Int,
    private val direction: Int,
    private val reduceMotion: Boolean,
) {
    fun enter(target: Placement?): EnterTransition {
        if (target == null || target == Placement.Tab) return EnterTransition.None
        val fade = fadeIn(tween(FADE_IN_MS, easing = StandardEasing))
        if (reduceMotion) return fadeIn(tween(SLIDE_IN_MS, easing = StandardEasing))
        return fade + slideInHorizontally(tween(SLIDE_IN_MS, delayMillis = FADE_LEADS_MS, easing = StandardEasing)) {
            direction * slidePx
        }
    }

    /**
     * The screen underneath stays visible while a pushed screen arrives over it.
     */
    fun exitUnder(target: Placement?): ExitTransition {
        if (target == null || target == Placement.Tab) return ExitTransition.None
        return fadeOut(tween(SLIDE_IN_MS + FADE_LEADS_MS), targetAlpha = 1f)
    }

    fun popEnterUnder(): EnterTransition = EnterTransition.None

    fun popExit(leaving: Placement?): ExitTransition {
        if (leaving == null || leaving == Placement.Tab) return ExitTransition.None
        val fade = fadeOut(tween(FADE_OUT_MS, easing = StandardEasing))
        if (reduceMotion) return fade
        return fade + slideOutHorizontally(tween(SLIDE_OUT_MS, easing = StandardEasing)) { direction * slidePx }
    }
}

@Composable
internal fun rememberShellMotion(): ShellMotion {
    val context = LocalContext.current
    val slidePx = with(LocalDensity.current) { OsSpacing.md.roundToPx() }
    val direction = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1
    return remember(slidePx, direction) {
        val scale = Settings.Global.getFloat(context.contentResolver, Settings.Global.TRANSITION_ANIMATION_SCALE, 1f)
        ShellMotion(slidePx = slidePx, direction = direction, reduceMotion = scale == 0f)
    }
}
