package com.opensquadron.app.shell.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * Semantic colours that Material 3's [androidx.compose.material3.ColorScheme] has no built-in role
 * for: positive/cleared states (and positive amounts) and warning/review states. Stop and danger
 * states use Material 3's `error` roles directly. Every pair meets WCAG 2.2 AA (≥ 4.5:1) against
 * the Material 3 baseline light and dark surfaces.
 */
@Immutable
data class OsSemanticColors(
    val positive: Color,
    val onPositive: Color,
    val positiveContainer: Color,
    val onPositiveContainer: Color,
    val warning: Color,
    val onWarning: Color,
    val warningContainer: Color,
    val onWarningContainer: Color,
)

val LightSemanticColors = OsSemanticColors(
    positive = Color(0xFF146C2E),
    onPositive = Color(0xFFFFFFFF),
    positiveContainer = Color(0xFFD7F3DC),
    onPositiveContainer = Color(0xFF0A3818),
    warning = Color(0xFF8A5100),
    onWarning = Color(0xFFFFFFFF),
    warningContainer = Color(0xFFFFE5B8),
    onWarningContainer = Color(0xFF3D2200),
)

val DarkSemanticColors = OsSemanticColors(
    positive = Color(0xFF7AD896),
    onPositive = Color(0xFF003915),
    positiveContainer = Color(0xFF174F29),
    onPositiveContainer = Color(0xFFC4F5CE),
    warning = Color(0xFFF2BE5C),
    onWarning = Color(0xFF422C00),
    warningContainer = Color(0xFF5D3E00),
    onWarningContainer = Color(0xFFFFE2AC),
)

val LocalSemanticColors = staticCompositionLocalOf { LightSemanticColors }
