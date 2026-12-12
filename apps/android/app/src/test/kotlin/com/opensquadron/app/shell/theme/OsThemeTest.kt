package com.opensquadron.app.shell.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import java.io.File
import kotlin.math.pow
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OsThemeTest {

    @get:Rule
    val compose = createComposeRule()

    @Test
    fun dayUsesForestWithNativeTypography() {
        var scheme: ColorScheme? = null
        var typography: Typography? = null
        var shapes: Shapes? = null
        var semantic: OsSemanticColors? = null

        compose.setContent {
            OsTheme(darkTheme = false) {
                scheme = MaterialTheme.colorScheme
                typography = MaterialTheme.typography
                shapes = MaterialTheme.shapes
                semantic = OsTheme.semantic
            }
        }
        compose.waitForIdle()

        assertColorSchemeEquals(DayColors, requireNotNull(scheme))
        assertEquals(Typography(), typography)
        assertEquals(FontFamily.SansSerif, typography!!.bodyLarge.fontFamily)
        assertEquals(SquadronShapes, shapes)
        assertEquals(LightSemanticColors, semantic)
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun nightFollowsSystemSetting() {
        var isDark = false
        var scheme: ColorScheme? = null
        var semantic: OsSemanticColors? = null

        compose.setContent {
            isDark = isSystemInDarkTheme()
            OsTheme() {
                scheme = MaterialTheme.colorScheme
                semantic = OsTheme.semantic
            }
        }
        compose.waitForIdle()

        assertTrue(isDark, "Expected night qualifier to enable system dark theme")
        assertColorSchemeEquals(NightColors, requireNotNull(scheme))
        assertEquals(DarkSemanticColors, semantic)
    }

    @Test
    fun actionAndBodyColorsStayReadableInBothThemes() {
        assertEquals(Color(0xFF204C3B), DayColors.primary)
        assertEquals(Color(0xFFF8F7F0), DayColors.surface)
        assertEquals(Color(0xFF91DCB8), NightColors.primary)
        for (scheme in listOf(DayColors, NightColors)) {
            for (surface in listOf(scheme.surface, scheme.surfaceContainerLowest, scheme.surfaceContainerLow,
                scheme.surfaceContainer, scheme.surfaceContainerHigh, scheme.surfaceContainerHighest)) {
                for (ink in listOf(scheme.primary, scheme.onSurface, scheme.onSurfaceVariant, scheme.error)) {
                    assertTrue(contrast(ink, surface) >= 4.5, "Low contrast: $ink on $surface")
                }
            }
            for ((ink, fill) in listOf(
                scheme.onPrimary to scheme.primary, scheme.onPrimaryContainer to scheme.primaryContainer,
                scheme.onSecondary to scheme.secondary, scheme.onSecondaryContainer to scheme.secondaryContainer,
                scheme.onTertiary to scheme.tertiary, scheme.onTertiaryContainer to scheme.tertiaryContainer,
                scheme.onError to scheme.error, scheme.onErrorContainer to scheme.errorContainer,
                scheme.inverseOnSurface to scheme.inverseSurface,
            )) assertTrue(contrast(ink, fill) >= 4.5, "Low filled-control contrast: $ink on $fill")
        }
    }

    @Test
    fun semanticColorsMeetWcagAaOnAppSurfaces() {
        val light = DayColors
        val dark = NightColors
        val lightSurfaces = listOf(light.surface, light.surfaceContainerHigh, light.surfaceContainerHighest)
        val darkSurfaces = listOf(dark.surface, dark.surfaceContainerHigh, dark.surfaceContainerHighest)

        for (bg in lightSurfaces) {
            assertTrue(contrast(LightSemanticColors.positive, bg) >= 4.5, "Light positive contrast failed on $bg")
            assertTrue(contrast(LightSemanticColors.warning, bg) >= 4.5, "Light warning contrast failed on $bg")
        }
        assertTrue(contrast(LightSemanticColors.onPositive, LightSemanticColors.positive) >= 4.5)
        assertTrue(contrast(LightSemanticColors.onPositiveContainer, LightSemanticColors.positiveContainer) >= 4.5)
        assertTrue(contrast(LightSemanticColors.onWarning, LightSemanticColors.warning) >= 4.5)
        assertTrue(contrast(LightSemanticColors.onWarningContainer, LightSemanticColors.warningContainer) >= 4.5)

        for (bg in darkSurfaces) {
            assertTrue(contrast(DarkSemanticColors.positive, bg) >= 4.5, "Dark positive contrast failed on $bg")
            assertTrue(contrast(DarkSemanticColors.warning, bg) >= 4.5, "Dark warning contrast failed on $bg")
        }
        assertTrue(contrast(DarkSemanticColors.onPositive, DarkSemanticColors.positive) >= 4.5)
        assertTrue(contrast(DarkSemanticColors.onPositiveContainer, DarkSemanticColors.positiveContainer) >= 4.5)
        assertTrue(contrast(DarkSemanticColors.onWarning, DarkSemanticColors.warning) >= 4.5)
        assertTrue(contrast(DarkSemanticColors.onWarningContainer, DarkSemanticColors.warningContainer) >= 4.5)
    }

    @Test
    fun spacingUsesMaterialSteps() {
        assertEquals(4.dp, OsSpacing.xs)
        assertEquals(8.dp, OsSpacing.sm)
        assertEquals(12.dp, OsSpacing.md)
        assertEquals(16.dp, OsSpacing.lg)
        assertEquals(24.dp, OsSpacing.xl)
        assertEquals(48.dp, OsSpacing.touchTarget)
    }

    @Test
    fun brandMarkDrawableMatchesBrandSvgUnaltered() {
        val repoRoot = File(requireNotNull(System.getProperty("opensquadron.repoRoot")))
        val svg = File(repoRoot, "packages/ui-tokens/brand/mark.svg").readText()
        val xml = File(repoRoot, "apps/android/app/src/main/res/drawable/ic_brand_mark.xml").readText()

        val svgPaths = Regex("""d="([^"]+)"""").findAll(svg).map { it.groupValues[1] }.toList()
        val xmlPaths = Regex("""android:pathData="([^"]+)"""").findAll(xml).map { it.groupValues[1] }.toList()

        assertEquals(4, svgPaths.size)
        assertEquals(svgPaths, xmlPaths)
    }

    @Test
    fun ownedUiAndShellFilesHaveNoTokenImportsOrCustomFontsOrRawColors() {
        val repoRoot = File(requireNotNull(System.getProperty("opensquadron.repoRoot")))
        val appSrc = File(repoRoot, "apps/android/app/src/main/kotlin/com/opensquadron/app")
        val ownedRoots = listOf(File(appSrc, "ui"), File(appSrc, "shell"))
        // The lock screen and the notification builder draw outside the shell and follow the same theme.
        val outside = listOf(File(appSrc, "auth/AppLockGate.kt"), File(appSrc, "push/PushNotifier.kt"))
        assertTrue(outside.all { it.isFile })
        val kotlinFiles = ownedRoots.flatMap { root -> root.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList() } + outside
        assertTrue(kotlinFiles.isNotEmpty())

        for (file in kotlinFiles) {
            val text = file.readText()
            assertFalse(
                Regex("""^\s*import\s+opensquadron\.ui\.tokens\.""", RegexOption.MULTILINE).containsMatchIn(text),
                "${file.name} must not import opensquadron.ui.tokens.*",
            )
            assertFalse("R.font." in text, "${file.name} must not reference R.font.*")
            if (file.name != "SemanticColors.kt") {
                assertFalse("Color(0x" in text, "${file.name} must not define raw hex colour literals")
            }
        }
    }

    private fun assertColorSchemeEquals(expected: ColorScheme, actual: ColorScheme) {
        assertEquals(expected.primary, actual.primary)
        assertEquals(expected.onPrimary, actual.onPrimary)
        assertEquals(expected.primaryContainer, actual.primaryContainer)
        assertEquals(expected.onPrimaryContainer, actual.onPrimaryContainer)
        assertEquals(expected.secondary, actual.secondary)
        assertEquals(expected.secondaryContainer, actual.secondaryContainer)
        assertEquals(expected.tertiary, actual.tertiary)
        assertEquals(expected.tertiaryContainer, actual.tertiaryContainer)
        assertEquals(expected.background, actual.background)
        assertEquals(expected.onBackground, actual.onBackground)
        assertEquals(expected.surface, actual.surface)
        assertEquals(expected.onSurface, actual.onSurface)
        assertEquals(expected.surfaceVariant, actual.surfaceVariant)
        assertEquals(expected.onSurfaceVariant, actual.onSurfaceVariant)
        assertEquals(expected.error, actual.error)
        assertEquals(expected.onError, actual.onError)
        assertEquals(expected.errorContainer, actual.errorContainer)
        assertEquals(expected.onErrorContainer, actual.onErrorContainer)
        assertEquals(expected.outline, actual.outline)
        assertEquals(expected.outlineVariant, actual.outlineVariant)
        assertEquals(expected.surfaceContainer, actual.surfaceContainer)
        assertEquals(expected.surfaceContainerLow, actual.surfaceContainerLow)
        assertEquals(expected.surfaceContainerHigh, actual.surfaceContainerHigh)
        assertEquals(expected.surfaceContainerHighest, actual.surfaceContainerHighest)
    }

    private fun luminance(color: Color): Double {
        fun channel(c: Float): Double =
            if (c <= 0.04045f) c / 12.92 else ((c + 0.055) / 1.055).pow(2.4)
        return 0.2126 * channel(color.red) + 0.7152 * channel(color.green) + 0.0722 * channel(color.blue)
    }

    private fun contrast(a: Color, b: Color): Double {
        val hi = maxOf(luminance(a), luminance(b))
        val lo = minOf(luminance(a), luminance(b))
        return (hi + 0.05) / (lo + 0.05)
    }
}
