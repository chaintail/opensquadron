package com.opensquadron.app.shell.theme

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp

/** Window width bucket for adaptive layouts. */
enum class SizeClass { Narrow, Phone, Desktop }

private val NARROW_MAX = 359.dp
private val DESKTOP_MIN = 840.dp

private val StockTypography = Typography()
private val StockShapes = Shapes()

/**
 * Stock Material 3 app theme. Uses dynamic colour on Android 12+ and the Material 3 baseline
 * light/dark schemes otherwise, with default Material 3 typography (system font) and shapes.
 * Light and dark follow the system setting.
 */
@Composable
fun OsTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    dynamicColor: Boolean = true,
    content: @Composable () -> Unit,
) {
    val colorScheme = when {
        dynamicColor && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> {
            val context = LocalContext.current
            if (darkTheme) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        }
        darkTheme -> darkColorScheme()
        else -> lightColorScheme()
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
        shapes = StockShapes,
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

    /**
     * Compatibility bridge for callers outside owned paths (auth/AppLockGate.kt) that still pass
     * a token role; maps to stock Material 3 typography without importing `opensquadron.ui.tokens`.
     */
    @Deprecated("Use MaterialTheme.typography directly.")
    @Composable
    @ReadOnlyComposable
    fun text(role: Any): TextStyle {
        val type = MaterialTheme.typography
        val repr = role.toString()
        return when {
            "size=28" in repr || "size=32" in repr -> type.headlineMedium
            "size=24" in repr -> type.headlineSmall
            "size=18" in repr || "size=20" in repr -> type.titleMedium
            "weight=700" in repr && "size=16" in repr -> type.labelLarge
            "weight=600" in repr && ("size=15" in repr || "size=16" in repr) -> type.titleSmall
            "size=14" in repr -> type.bodyMedium
            "size=13" in repr -> type.bodySmall
            "size=12" in repr -> type.labelSmall
            else -> type.bodyLarge
        }
    }
}

private val LocalSizeClass = staticCompositionLocalOf { SizeClass.Phone }
