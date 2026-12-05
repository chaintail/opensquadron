package com.opensquadron.app.ui.kit

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicText
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import kotlinx.coroutines.delay

/**
 * "$319.53" in tabular figures. With [signed], positive amounts use `OsTheme.semantic.positive`
 * and negative amounts use `MaterialTheme.colorScheme.error`. [value] is an exact decimal string.
 */
@Composable
fun Money(
    value: String,
    rounding: Rounding,
    modifier: Modifier = Modifier,
    signed: Boolean = false,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    color: Color = MaterialTheme.colorScheme.onSurface,
) {
    val dir = if (signed) Fmt.compareExact(value, "0") else 0
    Text(
        text = Fmt.usd(value, rounding, if (signed) SignStyle.Always else SignStyle.Negative),
        modifier = modifier,
        style = style.tabular(),
        color = when {
            dir > 0 -> OsTheme.semantic.positive
            dir < 0 -> MaterialTheme.colorScheme.error
            else -> color
        },
        maxLines = 1,
        softWrap = false,
    )
}

/** Hero money figure in Material 3 `displayMedium` with tabular figures; symbol and cents muted. */
@Composable
fun MoneyDisplay(value: String, rounding: Rounding, modifier: Modifier = Modifier) {
    val p = Fmt.usdParts(value, rounding)
    val scheme = MaterialTheme.colorScheme
    val style = MaterialTheme.typography.displayMedium.tabular()
    val text = buildAnnotatedString {
        append(p.sign)
        withStyle(SpanStyle(color = scheme.onSurfaceVariant)) { append(p.symbol) }
        append(p.whole)
        withStyle(SpanStyle(color = scheme.onSurfaceVariant, fontSize = style.fontSize * 0.55f, letterSpacing = 0.sp)) {
            append(p.cents)
        }
    }
    Text(
        text = text,
        modifier = modifier.clearAndSetSemantics { contentDescription = Fmt.usd(value, rounding) },
        style = style,
        color = scheme.onSurface,
        maxLines = 1,
        softWrap = false,
    )
}

/**
 * A formatted value that updates in place with tabular figures. A rise tints positive and a fall
 * tints error, fading over [KitMotion.HIGHLIGHT_MS]. Nothing moves or flashes on first render.
 */
@Composable
fun LiveValue(
    value: String,
    text: String,
    modifier: Modifier = Modifier,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    color: Color = MaterialTheme.colorScheme.onSurface,
) {
    var previous by remember { mutableStateOf(value) }
    var direction by remember { mutableIntStateOf(0) }
    val tint = remember { Animatable(0f) }
    LaunchedEffect(value) {
        val c = Fmt.compareExact(value, previous)
        previous = value
        if (c != 0) {
            direction = c
            tint.snapTo(1f)
            tint.animateTo(0f, tween(KitMotion.HIGHLIGHT_MS, easing = KitMotion.EaseOut))
        }
    }
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val ink = if (direction > 0) semantic.positive else scheme.error
    val wash = if (direction > 0) semantic.positiveContainer else scheme.errorContainer
    BasicText(
        text = text,
        modifier = modifier.drawBehind {
            val k = tint.value
            if (k > 0f) {
                val pad = 2.dp.toPx()
                drawRoundRect(
                    color = wash.copy(alpha = wash.alpha * k),
                    topLeft = Offset(-pad, 0f),
                    size = Size(size.width + pad * 2, size.height),
                    cornerRadius = CornerRadius(pad),
                )
            }
        },
        style = style.tabular(),
        color = { lerp(color, ink, tint.value) },
        maxLines = 1,
        softWrap = false,
    )
}

/**
 * An address, key or signature in `FontFamily.Monospace`: short "5Fq2…Wd8K" by default, or the
 * full value wrapping, paired with a stock Material 3 copy `IconButton`.
 */
@Composable
fun KeyText(
    value: String,
    modifier: Modifier = Modifier,
    full: Boolean = false,
    short: (String) -> String = Fmt::shortKey,
) {
    Row(modifier, verticalAlignment = if (full) Alignment.Top else Alignment.CenterVertically) {
        Text(
            text = if (full) value else short(value),
            modifier = Modifier.weight(1f, fill = false),
            style = MaterialTheme.typography.bodyMedium.mono(),
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = if (full) Int.MAX_VALUE else 1,
            softWrap = full,
        )
        CopyButton(value)
    }
}

/** "9f2c41ab…7e10": a policy or input hash in monospace, eight and four, with copy. */
@Composable
fun HashText(value: String, modifier: Modifier = Modifier) = KeyText(value, modifier, short = Fmt::shortHash)

/** Stock Material 3 `IconButton` (48 dp target) that copies [value] and confirms with a check icon. */
@Composable
fun CopyButton(value: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(KitMotion.HIGHLIGHT_MS.toLong())
            copied = false
        }
    }
    IconButton(
        onClick = {
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            if (clipboard != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("key", value))
                copied = true
            }
        },
        modifier = modifier.semantics { contentDescription = if (copied) "Copied" else "Copy" },
    ) {
        KitGlyph(
            glyph = if (copied) Glyph.Check else Glyph.Copy,
            modifier = Modifier.size(OsSpacing.iconSmall),
            tint = if (copied) OsTheme.semantic.positive else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
