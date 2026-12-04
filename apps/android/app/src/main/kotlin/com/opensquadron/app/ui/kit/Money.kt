package com.opensquadron.app.ui.kit

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicText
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsMotion
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsType

/**
 * "$319.53". With [signed] the sign is always shown and a positive change takes the up colour;
 * a negative one stays ink (the minus says it). [value] is a contract `Exact` string.
 */
@Composable
fun Money(
    value: String,
    rounding: Rounding,
    modifier: Modifier = Modifier,
    signed: Boolean = false,
    style: TextStyle = roleStyle(OsType.body),
    color: Color = OsColor.Text.primary,
) {
    val dir = if (signed) Fmt.compareExact(value, "0") else 0
    Text(
        text = Fmt.usd(value, rounding, if (signed) SignStyle.Always else SignStyle.Negative),
        modifier = modifier,
        style = style,
        color = when {
            dir > 0 -> OsColor.Pnl.up
            dir < 0 -> OsColor.Pnl.down
            else -> color
        },
        maxLines = 1,
        softWrap = false,
    )
}

/** The one hero figure of a screen: `OsType.display`, "$" and the cents in the muted colour, cents at half size. */
@Composable
fun MoneyDisplay(value: String, rounding: Rounding, modifier: Modifier = Modifier) {
    val p = Fmt.usdParts(value, rounding)
    val style = roleStyle(OsType.display)
    val text = buildAnnotatedString {
        append(p.sign)
        withStyle(SpanStyle(color = OsColor.Text.muted)) { append(p.symbol) }
        append(p.whole)
        withStyle(SpanStyle(color = OsColor.Text.muted, fontSize = style.fontSize * 0.5f, letterSpacing = 0.sp)) { append(p.cents) }
    }
    Text(
        text = text,
        modifier = modifier.clearAndSetSemantics { contentDescription = Fmt.usd(value, rounding) },
        style = style,
        color = OsColor.Text.primary,
        maxLines = 1,
        softWrap = false,
    )
}

/**
 * A formatted value that updates in place. [value] is the exact figure behind [text], compared to
 * the previous one: a rise takes the up colour on a pass wash, a fall the down colour on a stop
 * wash, both fading over `OsMotion.highlightMs`. Nothing moves and nothing tints on first render.
 */
@Composable
fun LiveValue(
    value: String,
    text: String,
    modifier: Modifier = Modifier,
    style: TextStyle = roleStyle(OsType.body),
    color: Color = OsColor.Text.primary,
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
            tint.animateTo(0f, tween(OsMotion.highlightMs, easing = OsMotion.Ease.out))
        }
    }
    val ink = if (direction > 0) OsColor.Pnl.up else OsColor.Pnl.down
    val wash = if (direction > 0) OsColor.Verdict.passWash else OsColor.Verdict.stopWash
    BasicText(
        text = text,
        modifier = modifier.drawBehind {
            val k = tint.value
            if (k > 0f) {
                val pad = (OsSpace.step1 / 2).toPx()
                drawRoundRect(
                    color = wash.copy(alpha = wash.alpha * k),
                    topLeft = Offset(-pad, 0f),
                    size = Size(size.width + pad * 2, size.height),
                    cornerRadius = CornerRadius(pad),
                )
            }
        },
        style = style,
        color = { lerp(color, ink, tint.value) },
        maxLines = 1,
        softWrap = false,
    )
}

/**
 * A key or signature in `OsType.mono`: short "5Fq2…Wd8K" by default, or the full value wrapping
 * anywhere, with a copy button in a 48 dp hit area. After a copy the glyph turns to a check in the
 * pass colour for `OsMotion.highlightMs`.
 */
@Composable
fun KeyText(value: String, modifier: Modifier = Modifier, full: Boolean = false, short: (String) -> String = Fmt::shortKey) {
    Row(modifier, verticalAlignment = if (full) Alignment.Top else Alignment.CenterVertically) {
        Text(
            text = if (full) value else short(value),
            modifier = Modifier.weight(1f, fill = false),
            style = roleStyle(OsType.mono),
            color = OsColor.Text.primary,
            maxLines = if (full) Int.MAX_VALUE else 1,
            softWrap = full,
        )
        CopyButton(value)
    }
}

/** "9f2c41ab…7e10": a policy or input hash, eight and four, with copy. */
@Composable
fun HashText(value: String, modifier: Modifier = Modifier) = KeyText(value, modifier, short = Fmt::shortHash)

/** Copies [value]; the glyph turns to a check for `OsMotion.highlightMs`. 48 dp hit area. */
@Composable
fun CopyButton(value: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(OsMotion.highlightMs.toLong())
            copied = false
        }
    }
    val interaction = remember { MutableInteractionSource() }
    Box(
        modifier
            .size(OsLayout.touchTarget)
            .clickable(interactionSource = interaction, indication = null, role = Role.Button) {
                val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                if (clipboard != null) {
                    clipboard.setPrimaryClip(ClipData.newPlainText("key", value))
                    copied = true
                }
            }
            .semantics { contentDescription = if (copied) "Copied" else "Copy" },
        contentAlignment = Alignment.Center,
    ) {
        KitGlyph(
            glyph = if (copied) Glyph.Check else Glyph.Copy,
            modifier = Modifier.size(OsLayout.iconSmall).pressScale(interaction),
            tint = if (copied) OsColor.Verdict.pass else OsColor.Text.muted,
        )
    }
}
