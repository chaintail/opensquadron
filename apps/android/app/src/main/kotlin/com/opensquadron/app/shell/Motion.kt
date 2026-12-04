package com.opensquadron.app.shell

import android.provider.Settings
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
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
import opensquadron.ui.tokens.OsMotion
import opensquadron.ui.tokens.OsSpace

/** Opacity starts this long before the slide (docs/design/screens/cut1/README.md, motion table). */
private const val FADE_LEADS_MS = 40

/**
 * Screen changes. Tab switches do not move. A pushed screen fades in, then slides 12 dp from the
 * trailing side; going back reverses it, shorter. With reduce motion on, slides become fades.
 */
internal class ShellMotion(
    private val slidePx: Int,
    private val direction: Int,
    private val reduceMotion: Boolean,
) {
    private val easing = OsMotion.Easing.standard

    fun enter(target: Placement?): EnterTransition {
        if (target == null || target == Placement.Tab) return EnterTransition.None
        val fade = fadeIn(tween(OsMotion.normalMs, easing = easing))
        if (reduceMotion) return fadeIn(tween(OsMotion.enterMs, easing = easing))
        return fade + slideInHorizontally(tween(OsMotion.enterMs, delayMillis = FADE_LEADS_MS, easing = easing)) {
            direction * slidePx
        }
    }

    /**
     * The screen underneath stays fully visible and still while a pushed screen arrives over it:
     * an opacity change from 1 to 1 that lasts as long as the enter.
     */
    fun exitUnder(target: Placement?): ExitTransition {
        if (target == null || target == Placement.Tab) return ExitTransition.None
        return fadeOut(tween(OsMotion.enterMs + FADE_LEADS_MS), targetAlpha = 1f)
    }

    fun popEnterUnder(): EnterTransition = EnterTransition.None

    fun popExit(leaving: Placement?): ExitTransition {
        if (leaving == null || leaving == Placement.Tab) return ExitTransition.None
        val fade = fadeOut(tween(OsMotion.fastMs, easing = easing))
        if (reduceMotion) return fade
        return fade + slideOutHorizontally(tween(OsMotion.normalMs, easing = easing)) { direction * slidePx }
    }
}

@Composable
internal fun rememberShellMotion(): ShellMotion {
    val context = LocalContext.current
    val slidePx = with(LocalDensity.current) { OsSpace.step3.roundToPx() }
    val direction = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1
    return remember(slidePx, direction) {
        val scale = Settings.Global.getFloat(context.contentResolver, Settings.Global.TRANSITION_ANIMATION_SCALE, 1f)
        ShellMotion(slidePx = slidePx, direction = direction, reduceMotion = scale == 0f)
    }
}
