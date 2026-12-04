package com.opensquadron.app.ui.kit

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.sqrt
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

/**
 * Print patterns for bars, so colour is never the only signal. The geometry (line pitch, stroke)
 * belongs to the pattern as drawn in the reference entry, like a glyph's stroke.
 */
enum class Pattern { Solid, Hatch, Cross, Dots, Lines, Open }

private val PATTERNS = Pattern.entries

private val PITCH = 5.dp
private val LINE_PITCH = 4.5.dp
private val OUTLINE = 1.2.dp

/** The corner of a bar segment and a swatch: half of `OsRadius.sm`. */
private val SEGMENT_CORNER = OsRadius.sm / 2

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
    fun ring(w: Float) = drawRoundRect(color, topLeft = Offset(w / 2, w / 2), size = Size(size.width - w, size.height - w), cornerRadius = r, style = Stroke(w))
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
fun Swatch(pattern: Pattern, modifier: Modifier = Modifier, color: Color = OsColor.Text.primary) {
    Canvas(modifier.size(OsSpace.step3)) { drawPattern(pattern, color, SEGMENT_CORNER) }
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
 * Allocation across assets or vaults: one bar of patterned segments `OsStroke.focus` apart, and a
 * two-column legend with each name and share. [label] is what the bar says to a screen reader.
 */
@Composable
fun AllocationBar(segments: List<Segment>, label: String, modifier: Modifier = Modifier, legend: Boolean = true) {
    val total = remember(segments) { Fmt.sumExact(segments.map { it.value }) }
    fun patternOf(s: Segment, i: Int) = s.pattern ?: PATTERNS[i % PATTERNS.size]
    Column(modifier) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(OsSpace.step6)
                .clearAndSetSemantics { contentDescription = label },
            horizontalArrangement = Arrangement.spacedBy(OsStroke.focus),
        ) {
            segments.forEachIndexed { i, s ->
                // A share is a screen proportion here, not money.
                val share = Fmt.ratioBetween(Fmt.shareOf(s.value, total), "0", "100")
                val pattern = patternOf(s, i)
                Canvas(
                    Modifier
                        .weight(share.coerceAtLeast(0.0001f))
                        .widthIn(min = OsStroke.indicator)
                        .height(OsSpace.step6),
                ) { drawPattern(pattern, OsColor.Text.primary, SEGMENT_CORNER) }
            }
        }
        if (legend) {
            Column(Modifier.fillMaxWidth().padding(top = OsSpace.step3), verticalArrangement = Arrangement.spacedBy(OsSpace.step2)) {
                segments.withIndex().chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(OsSpace.step4)) {
                        pair.forEach { (i, s) ->
                            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(OsSpace.step2), verticalAlignment = Alignment.CenterVertically) {
                                Swatch(patternOf(s, i))
                                Text(
                                    text = s.label,
                                    modifier = Modifier.weight(1f),
                                    style = roleStyle(OsType.bodySmall),
                                    color = OsColor.Text.primary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (s.share != null) {
                                    Text(text = s.share, style = roleStyle(OsType.monoSmall), color = OsColor.Text.muted, maxLines = 1, softWrap = false)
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
    /** A target marker in the machine colour. */
    val mark: String? = null,
    val pattern: Pattern = Pattern.Solid,
)

/**
 * Labelled bars on one scale: exposure by venue, coverage against a target. Labels, tracks and
 * values line up in three columns across the rows.
 */
@Composable
fun MeterRows(rows: List<MeterRow>, modifier: Modifier = Modifier) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val labelStyle = roleStyle(OsType.bodySmall)
    val valueStyle = roleStyle(OsType.mono)
    val labelWidth = with(density) {
        maxOf(OsSpace.step7.roundToPx(), rows.maxOfOrNull { measurer.measure(it.label, labelStyle, maxLines = 1, softWrap = false).size.width } ?: 0).toDp()
    }
    val valueWidth = with(density) {
        (rows.maxOfOrNull { measurer.measure(Fmt.keepUnits(it.value), valueStyle, maxLines = 1, softWrap = false).size.width } ?: 0).toDp()
    }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    Column(modifier, verticalArrangement = Arrangement.spacedBy(OsSpace.step3)) {
        rows.forEach { r ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpace.step3), verticalAlignment = Alignment.CenterVertically) {
                Text(text = r.label, modifier = Modifier.width(labelWidth), style = labelStyle, color = OsColor.Text.secondary, maxLines = 1, softWrap = false)
                val fill = Fmt.fractionOfPercent(r.fill)
                val mark = r.mark?.let(Fmt::fractionOfPercent)
                Box(
                    Modifier
                        .weight(1f)
                        .height(OsSpace.step4)
                        .clip(RoundedCornerShape(SEGMENT_CORNER))
                        .background(OsColor.Surface.inset)
                        .drawBehind {
                            val w = size.width * fill
                            if (w > 0f) {
                                val left = if (rtl) size.width - w else 0f
                                clipRect(left = left, right = left + w) {
                                    drawPattern(r.pattern, OsColor.Text.primary, 0.dp)
                                }
                            }
                            if (mark != null) {
                                val x = if (rtl) size.width * (1f - mark) else size.width * mark
                                drawLine(OsColor.Machine.base, Offset(x, 0f), Offset(x, size.height), strokeWidth = OsStroke.focus.toPx())
                            }
                        }
                        .border(OsStroke.hairline, OsColor.Line.strong, RoundedCornerShape(SEGMENT_CORNER)),
                )
                Text(text = Fmt.keepUnits(r.value), modifier = Modifier.width(valueWidth), style = valueStyle, color = OsColor.Text.primary, maxLines = 1, softWrap = false)
            }
        }
    }
}

enum class GaugeTone { Ink, Pass, Review, Stop }

/**
 * A thin gauge: health, margin used, or a before and after pair. [value] and [before] are percent
 * strings. With [before], the change between the two is hatched, in the pass colour when it grew.
 * [label] is what it says to a screen reader; [text] is the value shown after the track.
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
    val ink = when (tone) {
        GaugeTone.Ink -> OsColor.Text.primary
        GaugeTone.Pass -> OsColor.Verdict.pass
        GaugeTone.Review -> OsColor.Verdict.review
        GaugeTone.Stop -> OsColor.Verdict.stop
    }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    Row(
        modifier.clearAndSetSemantics { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .weight(1f)
                .widthIn(min = OsSpace.step8)
                .height(OsStroke.stripEdge)
                .clip(RoundedCornerShape(OsStroke.hairline))
                .background(OsColor.Surface.inset)
                .drawBehind {
                    fun span(from: Float, to: Float, draw: DrawScope.() -> Unit) {
                        val a = if (rtl) size.width * (1f - to) else size.width * from
                        val b = if (rtl) size.width * (1f - from) else size.width * to
                        if (b > a) clipRect(left = a, right = b) { draw() }
                    }
                    if (was == null) {
                        span(0f, now) { drawRect(ink) }
                    } else {
                        val grew = now >= was
                        val lo = minOf(now, was)
                        val hi = maxOf(now, was)
                        span(0f, lo) { drawRect(ink) }
                        val diff = if (grew) OsColor.Verdict.pass else OsColor.Text.muted
                        span(lo, hi) {
                            diagonals(diff, 1.5.dp.toPx(), 4.dp.toPx(), rising = true)
                            drawRect(diff, topLeft = Offset(size.width * (if (rtl) 1f - hi else lo), 0f), size = Size(size.width * (hi - lo), size.height), style = Stroke(OsStroke.hairline.toPx()))
                        }
                    }
                },
        )
        if (text != null) {
            Text(text = Fmt.keepUnits(text), style = roleStyle(OsType.monoSmall), color = OsColor.Text.secondary, maxLines = 1, softWrap = false)
        }
    }
}
