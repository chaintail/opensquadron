package com.opensquadron.app.ui.kit

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import kotlin.math.sqrt

/**
 * Patterns for multi-segment bars, so colour is never the only signal.
 */
enum class Pattern { Solid, Hatch, Cross, Dots, Lines, Open }

private val PATTERNS = Pattern.entries
private val PITCH = 5.dp
private val LINE_PITCH = 4.5.dp
private val OUTLINE = 1.2.dp
private val SEGMENT_CORNER = 4.dp

private fun DrawScope.diagonals(color: Color, width: Float, pitch: Float, rising: Boolean) {
    val step = pitch * sqrt(2f)
    val h = size.height
    var c = -h
    while (c <= size.width + h) {
        if (rising) drawLine(color, Offset(c, h), Offset(c + h, 0f), strokeWidth = width)
        else drawLine(color, Offset(c, 0f), Offset(c + h, h), strokeWidth = width)
        c += step
    }
}

/** Fills the draw area with a pattern in [color], clipped to a rounded rectangle of [corner]. */
internal fun DrawScope.drawPattern(pattern: Pattern, color: Color, corner: Dp) {
    val r = CornerRadius(corner.toPx())
    val outline = OUTLINE.toPx()
    val pitch = PITCH.toPx()
    fun ring(w: Float) = drawRoundRect(
        color,
        topLeft = Offset(w / 2, w / 2),
        size = Size(size.width - w, size.height - w),
        cornerRadius = r,
        style = Stroke(w),
    )
    when (pattern) {
        Pattern.Solid -> drawRoundRect(color, cornerRadius = r)
        Pattern.Hatch -> {
            clipRect { diagonals(color, 1.6.dp.toPx(), pitch, rising = true) }
            ring(outline)
        }
        Pattern.Cross -> {
            clipRect {
                diagonals(color, 1.1.dp.toPx(), pitch, rising = true)
                diagonals(color, 1.1.dp.toPx(), pitch, rising = false)
            }
            ring(outline)
        }
        Pattern.Dots -> {
            val dot = 1.2.dp.toPx()
            var y = pitch / 2
            while (y < size.height) {
                var x = pitch / 2
                while (x < size.width) {
                    drawCircle(color, radius = dot, center = Offset(x, y))
                    x += pitch
                }
                y += pitch
            }
            ring(outline)
        }
        Pattern.Lines -> {
            val p = LINE_PITCH.toPx()
            var y = p / 2
            clipRect {
                while (y < size.height) {
                    drawLine(color, Offset(0f, y), Offset(size.width, y), strokeWidth = OUTLINE.toPx())
                    y += p
                }
            }
            ring(outline)
        }
        Pattern.Open -> ring(1.4.dp.toPx())
    }
}

/** A square of a pattern, for legends. */
@Composable
fun Swatch(pattern: Pattern, modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.primary) {
    Canvas(modifier.size(OsSpacing.md)) { drawPattern(pattern, color, SEGMENT_CORNER) }
}

/** One part of an allocation. [value] is an exact string; the width is its share of the sum. */
data class Segment(
    val key: String,
    val label: String,
    val value: String,
    /** Shown in the legend: "42.1%". */
    val share: String? = null,
    val pattern: Pattern? = null,
)

/**
 * Allocation across assets or vaults: one bar of patterned segments and a two-column legend with
 * each name and tabular share. [label] is what the bar says to a screen reader.
 */
@Composable
fun AllocationBar(segments: List<Segment>, label: String, modifier: Modifier = Modifier, legend: Boolean = true) {
    val total = remember(segments) { Fmt.sumExact(segments.map { it.value }) }
    val scheme = MaterialTheme.colorScheme
    fun patternOf(s: Segment, i: Int) = s.pattern ?: PATTERNS[i % PATTERNS.size]
    Column(modifier) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(OsSpacing.xl)
                .clearAndSetSemantics { contentDescription = label },
            horizontalArrangement = Arrangement.spacedBy(OsSpacing.xs),
        ) {
            segments.forEachIndexed { i, s ->
                // A share is a screen proportion here, not money.
                val share = Fmt.ratioBetween(Fmt.shareOf(s.value, total), "0", "100")
                val pattern = patternOf(s, i)
                Canvas(
                    Modifier
                        .weight(share.coerceAtLeast(0.0001f))
                        .widthIn(min = OsSpacing.xs)
                        .height(OsSpacing.xl),
                ) { drawPattern(pattern, scheme.primary, SEGMENT_CORNER) }
            }
        }
        if (legend) {
            Column(
                Modifier.fillMaxWidth().padding(top = OsSpacing.md),
                verticalArrangement = Arrangement.spacedBy(OsSpacing.sm),
            ) {
                segments.withIndex().chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.lg)) {
                        pair.forEach { (i, s) ->
                            Row(
                                Modifier.weight(1f),
                                horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Swatch(patternOf(s, i))
                                Text(
                                    text = s.label,
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = scheme.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (s.share != null) {
                                    Text(
                                        text = s.share,
                                        style = MaterialTheme.typography.labelMedium.tabular(),
                                        color = scheme.onSurfaceVariant,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                            }
                        }
                        if (pair.size == 1) Box(Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

/** One labelled bar on a shared scale. [fill] and [mark] are percent strings, "0" to "100". */
data class MeterRow(
    val key: String,
    val label: String,
    val fill: String,
    /** "6.0 SOL", "42%". */
    val value: String,
    /** Optional target marker in the tertiary role. */
    val mark: String? = null,
    val pattern: Pattern = Pattern.Solid,
)

/**
 * Labelled bars on one scale: exposure by venue, coverage against a target. Uses stock Material 3
 * `LinearProgressIndicator` for plain solid meters and a matching rounded Material track when a
 * pattern or target marker is drawn.
 */
@Composable
fun MeterRows(rows: List<MeterRow>, modifier: Modifier = Modifier) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val scheme = MaterialTheme.colorScheme
    val labelStyle = MaterialTheme.typography.bodyMedium
    val valueStyle = MaterialTheme.typography.bodyMedium.tabular()
    val labelWidth = with(density) {
        maxOf(
            OsSpacing.touchTarget.roundToPx(),
            rows.maxOfOrNull { measurer.measure(it.label, labelStyle, maxLines = 1, softWrap = false).size.width } ?: 0,
        ).toDp()
    }
    val valueWidth = with(density) {
        (rows.maxOfOrNull { measurer.measure(Fmt.keepUnits(it.value), valueStyle, maxLines = 1, softWrap = false).size.width } ?: 0).toDp()
    }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    Column(modifier, verticalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        rows.forEach { r ->
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(OsSpacing.md),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = r.label,
                    modifier = Modifier.width(labelWidth),
                    style = labelStyle,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    softWrap = false,
                )
                val fill = Fmt.fractionOfPercent(r.fill)
                val mark = r.mark?.let(Fmt::fractionOfPercent)
                if (mark == null && r.pattern == Pattern.Solid) {
                    LinearProgressIndicator(
                        progress = { fill },
                        modifier = Modifier.weight(1f).height(OsSpacing.sm),
                        trackColor = scheme.surfaceContainerHighest,
                    )
                } else {
                    Box(
                        Modifier
                            .weight(1f)
                            .height(OsSpacing.sm)
                            .clip(CircleShape)
                            .background(scheme.surfaceContainerHighest)
                            .drawBehind {
                                val w = size.width * fill
                                if (w > 0f) {
                                    val left = if (rtl) size.width - w else 0f
                                    clipRect(left = left, right = left + w) {
                                        drawPattern(r.pattern, scheme.primary, 0.dp)
                                    }
                                }
                                if (mark != null) {
                                    val x = if (rtl) size.width * (1f - mark) else size.width * mark
                                    drawLine(
                                        scheme.tertiary,
                                        Offset(x, 0f),
                                        Offset(x, size.height),
                                        strokeWidth = 2.dp.toPx(),
                                    )
                                }
                            },
                    )
                }
                Text(
                    text = Fmt.keepUnits(r.value),
                    modifier = Modifier.width(valueWidth),
                    style = valueStyle,
                    color = scheme.onSurface,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

enum class GaugeTone { Ink, Pass, Review, Stop }

/**
 * Stock Material 3 `LinearProgressIndicator` gauge for health, margin used, or a before-and-after
 * delta. [value] and [before] are percent strings; [label] is the accessible description; [text]
 * is the trailing tabular value.
 */
@Composable
fun Gauge(
    value: String,
    label: String,
    modifier: Modifier = Modifier,
    before: String? = null,
    tone: GaugeTone = GaugeTone.Ink,
    text: String? = null,
) {
    val now = Fmt.fractionOfPercent(value)
    val was = before?.let(Fmt::fractionOfPercent)
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val fill = when (tone) {
        GaugeTone.Ink -> scheme.primary
        GaugeTone.Pass -> semantic.positive
        GaugeTone.Review -> semantic.warning
        GaugeTone.Stop -> scheme.error
    }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    Row(
        modifier.clearAndSetSemantics { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (was == null) {
            LinearProgressIndicator(
                progress = { now },
                modifier = Modifier.weight(1f).widthIn(min = 64.dp),
                color = fill,
                trackColor = scheme.surfaceContainerHighest,
            )
        } else {
            val deltaColor = if (now >= was) semantic.positive else scheme.onSurfaceVariant
            Box(
                Modifier
                    .weight(1f)
                    .widthIn(min = 64.dp)
                    .height(OsSpacing.xs)
                    .clip(CircleShape)
                    .background(scheme.surfaceContainerHighest)
                    .drawBehind {
                        fun span(from: Float, to: Float, draw: DrawScope.() -> Unit) {
                            val a = if (rtl) size.width * (1f - to) else size.width * from
                            val b = if (rtl) size.width * (1f - from) else size.width * to
                            if (b > a) clipRect(left = a, right = b) { draw() }
                        }
                        val lo = minOf(now, was)
                        val hi = maxOf(now, was)
                        span(0f, lo) { drawRect(fill) }
                        span(lo, hi) { drawRect(deltaColor.copy(alpha = 0.55f)) }
                    },
            )
        }
        if (text != null) {
            Text(
                text = Fmt.keepUnits(text),
                style = MaterialTheme.typography.labelMedium.tabular(),
                color = scheme.onSurfaceVariant,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}
