package com.opensquadron.app.shell.theme

import androidx.compose.foundation.Canvas
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsMark
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

/** The mark: four darts in a diamond, drawn from the path data in `OsMark`. */
@Composable
fun Mark(modifier: Modifier = Modifier, color: Color = OsColor.Text.primary) {
    val paths = remember {
        listOf(OsMark.Darts.north, OsMark.Darts.west, OsMark.Darts.east, OsMark.Darts.south)
            .map { PathParser().parsePathString(it).toPath() }
    }
    val grid = remember { OsMark.viewBox.split(' ')[2].toFloat() }
    Canvas(modifier) {
        val side = size.minDimension
        translate(left = (size.width - side) / 2f, top = (size.height - side) / 2f) {
            scale(scale = side / grid, pivot = Offset.Zero) {
                paths.forEach { drawPath(it, color) }
            }
        }
    }
}

/** "OPEN" in the light wordmark role followed by "SQUADRON" in the heavy one, no space. */
@Composable
fun Wordmark(modifier: Modifier = Modifier, color: Color = OsColor.Text.primary) {
    val light = OsTheme.text(OsType.wordmarkLight)
    val heavy = OsTheme.text(OsType.wordmark)
    val word = remember(light, heavy) {
        buildAnnotatedString {
            withStyle(light.toSpanStyle()) { append("OPEN") }
            withStyle(heavy.toSpanStyle()) { append("SQUADRON") }
        }
    }
    Text(
        text = word,
        style = heavy,
        color = color,
        maxLines = 1,
        softWrap = false,
        modifier = modifier.semantics { contentDescription = "OpenSquadron" },
    )
}

/** Shell glyphs on the 24 dp icon grid, stroked at `OsStroke.icon`; tinted where drawn. */
object Glyphs {
    private val grid = OsLayout.icon.value
    private val stroke = OsStroke.icon.value

    val Back: ImageVector = ImageVector.Builder(
        name = "back",
        defaultWidth = OsLayout.icon,
        defaultHeight = OsLayout.icon,
        viewportWidth = grid,
        viewportHeight = grid,
        autoMirror = true,
    ).apply {
        path(
            stroke = SolidColor(Color.Black),
            strokeLineWidth = stroke,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
        ) {
            moveTo(19f, 12f)
            lineTo(5f, 12f)
            moveTo(11f, 6f)
            lineTo(5f, 12f)
            lineTo(11f, 18f)
        }
    }.build()

    val More: ImageVector = ImageVector.Builder(
        name = "more",
        defaultWidth = OsLayout.icon,
        defaultHeight = OsLayout.icon,
        viewportWidth = grid,
        viewportHeight = grid,
    ).apply {
        path(fill = SolidColor(Color.Black)) {
            for (y in listOf(5f, 12f, 19f)) {
                moveTo(12f, y - stroke)
                arcToRelative(stroke, stroke, 0f, isMoreThanHalf = true, isPositiveArc = true, dx1 = 0f, dy1 = 2 * stroke)
                arcToRelative(stroke, stroke, 0f, isMoreThanHalf = true, isPositiveArc = true, dx1 = 0f, dy1 = -2 * stroke)
                close()
            }
        }
    }.build()
}
