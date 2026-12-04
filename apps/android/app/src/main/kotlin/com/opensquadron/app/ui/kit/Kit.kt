package com.opensquadron.app.ui.kit

import android.graphics.Paint
import android.provider.Settings
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.util.Locale
import com.opensquadron.app.shell.theme.OsTheme
import opensquadron.ui.tokens.OsMotion
import opensquadron.ui.tokens.OsShadowLayer
import opensquadron.ui.tokens.OsTypeRole

/** Opacity of a disabled control: 40% (docs/design/screens/cut1/README.md, acknowledgement gate). */
internal const val DISABLED_ALPHA = 0.4f

/** Opacity leads movement by this much in every enter (docs/design/screens/cut1/README.md, motion). */
internal const val FADE_LEADS_MS = 40

/** The sheet scrim: ink at 34% (the web kit's backdrop). */
internal const val SCRIM_ALPHA = 0.34f

/** The text style of a token role at the current window size. */
@Composable
@ReadOnlyComposable
internal fun roleStyle(role: OsTypeRole): TextStyle = OsTheme.text(role)

/** Upper-cases text for roles that are set in capitals (`placard`, `tag`, `tabLabel`). */
internal fun String.forRole(role: OsTypeRole): String = if (role.uppercase) uppercase(Locale.ROOT) else this

/**
 * True when the system "Remove animations" setting is on. Slides and scales then become fades of
 * the same length; the hold fill still runs, because it is the signal.
 */
@Composable
fun rememberReduceMotion(): Boolean {
    val resolver = LocalContext.current.contentResolver
    return remember(resolver) {
        Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
}

/**
 * Press feedback: scale to `OsMotion.pressScale` over `OsMotion.pressMs` from the first frame of
 * the press, back from wherever it is on release. Disabled controls and reduce motion do not scale.
 * The scale is read in the draw phase, so a press never recomposes.
 */
@Composable
internal fun Modifier.pressScale(interaction: InteractionSource, enabled: Boolean = true): Modifier {
    val pressed by interaction.collectIsPressedAsState()
    val reduce = rememberReduceMotion()
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled && !reduce) OsMotion.pressScale else 1f,
        animationSpec = tween(OsMotion.pressMs, easing = OsMotion.Easing.press),
        label = "press",
    )
    return graphicsLayer {
        scaleX = scale
        scaleY = scale
    }
}

/**
 * Draws a token elevation (`OsElevation.card`, `OsElevation.lift`) behind a rounded rectangle of
 * the element's size. Each layer keeps its offset, blur and spread; a layer without blur is a
 * solid offset edge.
 */
internal fun Modifier.osShadow(layers: List<OsShadowLayer>, corner: Dp): Modifier = drawWithCache {
    val r = corner.toPx()
    val paints = layers.map { layer ->
        Paint(Paint.ANTI_ALIAS_FLAG).apply {
            if (layer.blur == 0.dp) {
                color = layer.color.toArgb()
            } else {
                color = Color.Transparent.toArgb()
                // CSS blur is twice the Gaussian sigma; Android's radius maps to sigma by 0.57735 r + 0.5.
                val sigma = layer.blur.toPx() / 2f
                val radius = ((sigma - 0.5f) / 0.57735f).coerceAtLeast(0.5f)
                setShadowLayer(radius, layer.x.toPx(), layer.y.toPx(), layer.color.toArgb())
            }
        }
    }
    onDrawBehind {
        drawIntoCanvas { canvas ->
            layers.forEachIndexed { i, layer ->
                val spread = layer.spread.toPx()
                val solid = layer.blur == 0.dp
                val dx = if (solid) layer.x.toPx() else 0f
                val dy = if (solid) layer.y.toPx() else 0f
                canvas.nativeCanvas.drawRoundRect(
                    -spread + dx, -spread + dy, size.width + spread + dx, size.height + spread + dy,
                    r, r, paints[i],
                )
            }
        }
    }
}
