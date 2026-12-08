package com.opensquadron.app.ui.kit

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.dp

/**
 * Kit icons backed by the stock Material icons already in the build, with 24 dp Material-grid
 * vectors for the few symbols not included in `material-icons-core`.
 */
enum class Glyph {
    Check,
    X,
    Close,
    Bang,
    Dash,
    Dart,
    DartOpen,
    Play,
    Back,
    Right,
    Up,
    Down,
    Copy,
    Clock,
    Spark,
}

private object ExtraVectors {
    private val mask = SolidColor(Color.Black)

    val Dash: ImageVector = ImageVector.Builder(
        name = "dash",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(fill = mask) {
            moveTo(19f, 13f)
            horizontalLineTo(5f)
            verticalLineTo(11f)
            horizontalLineTo(19f)
            verticalLineTo(13f)
            close()
        }
    }.build()

    val Copy: ImageVector = ImageVector.Builder(
        name = "copy",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(fill = mask) {
            moveTo(16f, 1f)
            horizontalLineTo(4f)
            curveTo(2.9f, 1f, 2f, 1.9f, 2f, 3f)
            verticalLineTo(17f)
            horizontalLineTo(4f)
            verticalLineTo(3f)
            horizontalLineTo(16f)
            verticalLineTo(1f)
            close()
            moveTo(19f, 5f)
            horizontalLineTo(8f)
            curveTo(6.9f, 5f, 6f, 5.9f, 6f, 7f)
            verticalLineTo(21f)
            curveTo(6f, 22.1f, 6.9f, 23f, 8f, 23f)
            horizontalLineTo(19f)
            curveTo(20.1f, 23f, 21f, 22.1f, 21f, 21f)
            verticalLineTo(7f)
            curveTo(21f, 5.9f, 20.1f, 5f, 19f, 5f)
            close()
            moveTo(19f, 21f)
            horizontalLineTo(8f)
            verticalLineTo(7f)
            horizontalLineTo(19f)
            verticalLineTo(21f)
            close()
        }
    }.build()

    val Clock: ImageVector = ImageVector.Builder(
        name = "clock",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(fill = mask) {
            moveTo(11.99f, 2f)
            curveTo(6.47f, 2f, 2f, 6.48f, 2f, 12f)
            reflectiveCurveTo(6.47f, 22f, 11.99f, 22f)
            curveTo(17.52f, 22f, 22f, 17.52f, 22f, 12f)
            reflectiveCurveTo(17.52f, 2f, 11.99f, 2f)
            close()
            moveTo(12f, 20f)
            curveTo(7.58f, 20f, 4f, 16.42f, 4f, 12f)
            reflectiveCurveTo(7.58f, 4f, 12f, 4f)
            reflectiveCurveTo(20f, 7.58f, 20f, 12f)
            reflectiveCurveTo(16.42f, 20f, 12f, 20f)
            close()
            moveTo(12.5f, 7f)
            horizontalLineTo(11f)
            verticalLineTo(13f)
            lineTo(16.25f, 16.15f)
            lineTo(17f, 14.92f)
            lineTo(12.5f, 12.25f)
            verticalLineTo(7f)
            close()
        }
    }.build()

    // Signer chevron from packages/ui-tokens/brand/signer.svg scaled onto a 24 dp grid.
    val Dart: ImageVector = ImageVector.Builder(
        name = "dart",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(fill = mask) {
            moveTo(12f, 3f)
            lineTo(20f, 19.5f)
            lineTo(12f, 15f)
            lineTo(4f, 19.5f)
            close()
        }
    }.build()

    val DartOpen: ImageVector = ImageVector.Builder(
        name = "dart-open",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(
            stroke = mask,
            strokeLineWidth = 2f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
        ) {
            moveTo(12f, 4f)
            lineTo(19f, 18.5f)
            lineTo(12f, 14.5f)
            lineTo(5f, 18.5f)
            close()
        }
    }.build()
}

private fun Glyph.vector(): ImageVector = when (this) {
    Glyph.Check -> Icons.Filled.Check
    Glyph.X -> Icons.Filled.Close
    Glyph.Close -> Icons.Filled.Close
    Glyph.Bang -> Icons.Filled.Warning
    Glyph.Dash -> ExtraVectors.Dash
    Glyph.Dart -> ExtraVectors.Dart
    Glyph.DartOpen -> ExtraVectors.DartOpen
    Glyph.Play -> Icons.Filled.PlayArrow
    Glyph.Back -> Icons.AutoMirrored.Filled.ArrowBack
    Glyph.Right -> Icons.AutoMirrored.Filled.KeyboardArrowRight
    Glyph.Up -> Icons.Filled.KeyboardArrowUp
    Glyph.Down -> Icons.Filled.KeyboardArrowDown
    Glyph.Copy -> ExtraVectors.Copy
    Glyph.Clock -> ExtraVectors.Clock
    Glyph.Spark -> Icons.Filled.Star
}

/**
 * Draws a decorative icon tinted with [tint]; the enclosing control provides the accessible name.
 * Directional icons mirror automatically in right-to-left layouts.
 */
@Composable
fun KitGlyph(glyph: Glyph, modifier: Modifier = Modifier, tint: Color = LocalContentColor.current) {
    Icon(
        imageVector = glyph.vector(),
        contentDescription = null,
        modifier = modifier,
        tint = tint,
    )
}
