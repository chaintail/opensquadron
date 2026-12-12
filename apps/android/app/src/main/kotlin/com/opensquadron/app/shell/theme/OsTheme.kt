package com.opensquadron.app.shell.theme

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp

/** Window width bucket for adaptive layouts. */
enum class SizeClass { Narrow, Phone, Desktop }

private val NARROW_MAX = 359.dp
private val DESKTOP_MIN = 840.dp

private val StockTypography = Typography()
internal val SquadronShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

/** Native typography and system dark mode, with a consistent vault palette on every device. */
@Composable
fun OsTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    dynamicColor: Boolean = false,
    content: @Composable () -> Unit,
) {
    val colorScheme = when {
        dynamicColor && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
            val context = LocalContext.current
            if (darkTheme) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        }
        darkTheme -> NightColors
        else -> DayColors
    }
    val semantic = if (darkTheme) DarkSemanticColors else LightSemanticColors
    val width = LocalConfiguration.current.screenWidthDp.dp
    val sizeClass = when {
        width <= NARROW_MAX -> SizeClass.Narrow
        width >= DESKTOP_MIN -> SizeClass.Desktop
        else -> SizeClass.Phone
    }
    MaterialTheme(
        colorScheme = colorScheme,
        typography = StockTypography,
        shapes = SquadronShapes,
    ) {
        CompositionLocalProvider(
            LocalSemanticColors provides semantic,
            LocalSizeClass provides sizeClass,
            LocalContentColor provides colorScheme.onSurface,
        ) {
            content()
        }
    }
}

object OsTheme {
    /** Semantic colours not covered by Material 3's colour scheme (positive, warning). */
    val semantic: OsSemanticColors
        @Composable
        @ReadOnlyComposable
        get() = LocalSemanticColors.current

    @Composable
    @ReadOnlyComposable
    fun sizeClass(): SizeClass = LocalSizeClass.current
}

private val LocalSizeClass = staticCompositionLocalOf { SizeClass.Phone }
