package com.opensquadron.app.ui.kit

import androidx.compose.foundation.layout.Spacer
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import opensquadron.ui.tokens.OsGlyph

/** One stroke or fill of a glyph, in its own view box. Stroke widths belong to the glyph as drawn. */
internal class GlyphPart(val d: String, val fill: Boolean = false, val width: Float = 1.6f)

/**
 * The kit's glyph set, from the reference entry's symbols (the web kit's `glyph.ts`). Hints are
 * glyphs: check passed, bang look twice, x stop, right before to after, up and down against a
 * reference, copy, clock, dart for a signature, dart outline for the agent.
 */
enum class Glyph(internal val box: Float, internal val parts: List<GlyphPart>, internal val directional: Boolean = false) {
    Check(24f, listOf(GlyphPart("M5 12.5 10 17.2 19 7", width = 3f))),
    X(24f, listOf(GlyphPart("M6.5 6.5l11 11M17.5 6.5l-11 11", width = 3f))),
    Close(24f, listOf(GlyphPart("M6.5 6.5l11 11M17.5 6.5l-11 11", width = 1.8f))),
    Bang(24f, listOf(GlyphPart("M12 5.5v8.5M12 18.2v.3", width = 3.2f))),
    Dash(24f, listOf(GlyphPart("M7 12h10", width = 3f))),
    Dart(16f, listOf(GlyphPart(OsGlyph.dart, fill = true))),
    DartOpen(16f, listOf(GlyphPart(OsGlyph.dartOpen, width = 1.5f))),
    Play(24f, listOf(GlyphPart("M7.5 4.8v14.4L19 12Z", fill = true))),
    Back(24f, listOf(GlyphPart("M15 5 8 12l7 7", width = 1.8f)), directional = true),
    Right(24f, listOf(GlyphPart("M9 5l7 7-7 7", width = 1.8f)), directional = true),
    Up(24f, listOf(GlyphPart("M12 19V5.5M6 11.5l6-6 6 6", width = 2.4f))),
    Down(24f, listOf(GlyphPart("M12 5v13.5M6 12.5l6 6 6-6", width = 2.4f))),
    Copy(
        24f,
        listOf(
            GlyphPart(
                "M8.5 10.1a1.6 1.6 0 0 1 1.6-1.6h8.3a1.6 1.6 0 0 1 1.6 1.6v8.3a1.6 1.6 0 0 1-1.6 1.6h-8.3a1.6 1.6 0 0 1-1.6-1.6Z" +
                    "M15.5 8.5V5.6A1.6 1.6 0 0 0 13.9 4H5.6A1.6 1.6 0 0 0 4 5.6v8.3a1.6 1.6 0 0 0 1.6 1.6h2.9",
                width = 1.6f,
            ),
        ),
    ),
    Clock(24f, listOf(GlyphPart("M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4ZM12 7.5V12l3 2", width = 1.8f))),
    Spark(24f, listOf(GlyphPart("M12 3.5 13.9 10.1 20.5 12 13.9 13.9 12 20.5 10.1 13.9 3.5 12 10.1 10.1Z", fill = true))),
    ;

    internal val paths: List<Path> by lazy { parts.map { PathParser().parsePathString(it.d).toPath() } }
}

/**
 * Draws a glyph centred in its box, tinted. Decorative: the control around it carries the
 * accessible name. Directional glyphs mirror in right-to-left layouts.
 */
@Composable
fun KitGlyph(glyph: Glyph, modifier: Modifier = Modifier, tint: Color = LocalContentColor.current) {
    val mirror = glyph.directional && LocalLayoutDirection.current == LayoutDirection.Rtl
    Spacer(
        modifier.drawWithCache {
            val side = size.minDimension
            val k = side / glyph.box
            val strokes = glyph.parts.map { Stroke(width = it.width, cap = StrokeCap.Round, join = StrokeJoin.Round) }
            onDrawBehind {
                translate(left = (size.width - side) / 2f, top = (size.height - side) / 2f) {
                    scale(scaleX = if (mirror) -1f else 1f, scaleY = 1f, pivot = Offset(side / 2f, side / 2f)) {
                        scale(scale = k, pivot = Offset.Zero) {
                            glyph.parts.forEachIndexed { i, part ->
                                if (part.fill) drawPath(glyph.paths[i], tint) else drawPath(glyph.paths[i], tint, style = strokes[i])
                            }
                        }
                    }
                }
            }
        },
    )
}
