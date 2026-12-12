package com.opensquadron.app.shell.theme

import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * Semantic colours that Material 3's [androidx.compose.material3.ColorScheme] has no built-in role
 * for: positive/cleared states (and positive amounts) and warning/review states. Stop and danger
 * states use Material 3's `error` roles directly. Every pair meets WCAG 2.2 AA (≥ 4.5:1) against
 * the light and dark app surfaces.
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


// Warm paper, cool ink and the same forest accent as the desktop and iPhone apps.
// Positive/stop semantics stay distinct from a selected tab or primary action.
internal val DayColors = lightColorScheme(
    primary = Color(0xFF204C3B),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD9EDDF),
    onPrimaryContainer = Color(0xFF123D2B),
    inversePrimary = Color(0xFF91DCB8),
    secondary = Color(0xFF3D5B50),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFE2EEE5),
    onSecondaryContainer = Color(0xFF183C30),
    tertiary = Color(0xFF345D68),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFDAEFF3),
    onTertiaryContainer = Color(0xFF123C45),
    background = Color(0xFFF8F7F0),
    onBackground = Color(0xFF161D1A),
    surface = Color(0xFFF8F7F0),
    onSurface = Color(0xFF161D1A),
    surfaceTint = Color(0xFF204C3B),
    surfaceVariant = Color(0xFFE9EDE5),
    onSurfaceVariant = Color(0xFF4C5A53),
    inverseSurface = Color(0xFF27362F),
    inverseOnSurface = Color(0xFFF4F7F2),
    outline = Color(0xFF69766F),
    outlineVariant = Color(0xFFDADFD7),
    surfaceBright = Color(0xFFFFFFFF),
    surfaceDim = Color(0xFFE4E7DE),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFFFFEFA),
    surfaceContainer = Color(0xFFF2F4ED),
    surfaceContainerHigh = Color(0xFFECEFE7),
    surfaceContainerHighest = Color(0xFFE5EAE1),
)

internal val NightColors = darkColorScheme(
    primary = Color(0xFF91DCB8),
    onPrimary = Color(0xFF083624),
    primaryContainer = Color(0xFF1B503A),
    onPrimaryContainer = Color(0xFFD9F5E4),
    inversePrimary = Color(0xFF204C3B),
    secondary = Color(0xFFB2D0BE),
    onSecondary = Color(0xFF17372A),
    secondaryContainer = Color(0xFF304D41),
    onSecondaryContainer = Color(0xFFDDEDE3),
    tertiary = Color(0xFFA3D1DE),
    onTertiary = Color(0xFF09333C),
    tertiaryContainer = Color(0xFF204A55),
    onTertiaryContainer = Color(0xFFD6F1F6),
    background = Color(0xFF101713),
    onBackground = Color(0xFFEFF4EF),
    surface = Color(0xFF101713),
    onSurface = Color(0xFFEFF4EF),
    surfaceTint = Color(0xFF91DCB8),
    surfaceVariant = Color(0xFF303E36),
    onSurfaceVariant = Color(0xFFC0CDC5),
    inverseSurface = Color(0xFFE6EDE7),
    inverseOnSurface = Color(0xFF132119),
    outline = Color(0xFF8E9E94),
    outlineVariant = Color(0xFF3D4C44),
    surfaceBright = Color(0xFF34443B),
    surfaceDim = Color(0xFF0B100D),
    surfaceContainerLowest = Color(0xFF0B100D),
    surfaceContainerLow = Color(0xFF18211C),
    surfaceContainer = Color(0xFF1C2821),
    surfaceContainerHigh = Color(0xFF243129),
    surfaceContainerHighest = Color(0xFF2C3B32),
)
