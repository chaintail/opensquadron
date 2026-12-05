package com.opensquadron.app.ui.kit

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import java.io.File
import kotlin.test.assertTrue
import org.junit.AfterClass
import org.junit.BeforeClass
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w412dp-h915dp-xhdpi")
class KitRenderTest {

    @get:Rule
    val compose = createComposeRule()

    @Test
    fun renderKitControlsLight() = capture("kit-controls-light") {
        OsTheme(dynamicColor = false) { KitControlsGallery() }
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderKitControlsDark() = capture("kit-controls-dark") {
        OsTheme(dynamicColor = false) { KitControlsGallery() }
    }

    @Test
    @Config(qualifiers = "w360dp-h915dp-xhdpi")
    fun renderKitControlsCompactLargeFont() = capture("kit-controls-360-scale13-light") {
        val base = LocalDensity.current
        CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale = 1.3f)) {
            OsTheme(dynamicColor = false) { KitControlsGallery() }
        }
    }

    @Test
    fun renderKitDataLight() = capture("kit-data-light") {
        OsTheme(dynamicColor = false) { KitDataGallery() }
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderKitDataDark() = capture("kit-data-dark") {
        OsTheme(dynamicColor = false) { KitDataGallery() }
    }

    @Test
    fun renderHoldStatesLight() = capture("hold-states-light") {
        OsTheme(dynamicColor = false) { HoldStatesGallery() }
    }

    @Test
    @Config(qualifiers = "w412dp-h915dp-night-xhdpi")
    fun renderHoldStatesDark() = capture("hold-states-dark") {
        OsTheme(dynamicColor = false) { HoldStatesGallery() }
    }

    private fun capture(name: String, content: @Composable () -> Unit) {
        shotDir.mkdirs()
        val out = File(shotDir, "$name.png")
        compose.setContent(content)
        compose.waitForIdle()
        compose.onRoot().captureRoboImage(out.path)
        assertTrue(out.exists() && out.length() > 1000L, "Expected non-empty render at ${out.absolutePath}")
    }

    companion object {
        private val shotDir = File("build/roborazzi")
        private var previousRecord: String? = null
        private var previousVerify: String? = null

        @JvmStatic
        @BeforeClass
        fun enableRecording() {
            previousRecord = System.getProperty("roborazzi.test.record")
            previousVerify = System.getProperty("roborazzi.test.verify")
            System.setProperty("roborazzi.test.record", "true")
            System.setProperty("roborazzi.test.verify", "false")
        }

        @JvmStatic
        @AfterClass
        fun restoreRecording() {
            if (previousRecord == null) System.clearProperty("roborazzi.test.record")
            else System.setProperty("roborazzi.test.record", previousRecord!!)
            if (previousVerify == null) System.clearProperty("roborazzi.test.verify")
            else System.setProperty("roborazzi.test.verify", previousVerify!!)
        }
    }
}

@Composable
private fun SectionHeading(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.titleSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun KitControlsGallery() {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.lg),
        ) {
            SectionHeading("Buttons")
            Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                OsButton(label = "Approve", onClick = {}, tone = ButtonTone.Primary)
                OsButton(label = "Review", onClick = {}, tone = ButtonTone.Secondary)
                OsIconButton(glyph = Glyph.Copy, label = "Copy", onClick = {})
            }
            Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                OsButton(label = "Reject", onClick = {}, tone = ButtonTone.Danger, small = true)
                OsButton(label = "Executed", onClick = {}, tone = ButtonTone.Pass, small = true, glyph = Glyph.Check)
                OsButton(label = "Locked", onClick = {}, tone = ButtonTone.Primary, small = true, enabled = false)
            }

            HorizontalDivider()
            SectionHeading("Filters")
            TagRow {
                FilterChip(label = "All", selected = true, onClick = {}, count = 12)
                FilterChip(label = "Needs you", selected = false, onClick = {}, count = 3)
                FilterChip(label = "Executed", selected = false, onClick = {})
            }

            HorizontalDivider()
            SectionHeading("Tags and verdicts")
            TagRow {
                Tag(TagId.SimulatedAsVault)
                Tag(TagId.OnChain)
                Tag(TagId.Policy)
                Tag(TagId.NotSimulated)
                Tag(TagId.Contradicted)
                Tag(TagId.Stale)
            }
            TagRow {
                VerdictChip("pass")
                VerdictChip("review")
                VerdictChip("stop")
                KeeperTags()
            }

            HorizontalDivider()
            SectionHeading("Checks, sources and settlement")
            val now = 1_760_000_000_000L
            TagRow {
                CheckChip("Known address", tone = CheckTone.Pass)
                CheckChip("Price −0.4%", tone = CheckTone.Review)
                CheckChip("Signer mismatch", tone = CheckTone.Stop)
                CheckChip("No policy check", tone = CheckTone.None)
            }
            TagRow {
                SourceChip("pyth", observedAtMs = now - 4_000L, nowMs = now, freshMs = 30_000L)
                SourceChip("coingecko", observedAtMs = now - 125_000L, nowMs = now, freshMs = 30_000L)
                CountdownChip(executableAtMs = now + 42_000L, nowMs = now)
                CountdownChip(executableAtMs = now - 1_000L, nowMs = now)
            }
            TagRow {
                SettlementChip("pending")
                SettlementChip("filled")
                SettlementChip("refundPending")
                SettlementChip("failed")
            }
        }
    }
}

@Composable
private fun KitDataGallery() {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.lg),
        ) {
            SectionHeading("Amounts and keys")
            MoneyDisplay(value = "128450.75", rounding = Rounding.HalfEven)
            Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.lg)) {
                Money(value = "319.53", rounding = Rounding.HalfEven)
                Money(value = "42.10", rounding = Rounding.HalfEven, signed = true)
                Money(value = "-12.50", rounding = Rounding.HalfEven, signed = true)
                LiveValue(value = "182.40", text = "$182.40")
            }
            Row(horizontalArrangement = Arrangement.spacedBy(OsSpacing.lg)) {
                KeyText("5Fq2K9xP3mN7vR8wL4jT6yB1cD2eF3gH4iJ5kL6mWd8K")
                HashText("9f2c41ab88e104d0a3b7e10")
            }

            HorizontalDivider()
            SectionHeading("Allocation and gauges")
            AllocationBar(
                segments = listOf(
                    Segment("usdc", "USDC", "58", "58.0%"),
                    Segment("sol", "SOL", "28", "28.0%"),
                    Segment("jitosol", "JitoSOL", "14", "14.0%"),
                ),
                label = "Vault allocation",
            )
            MeterRows(
                rows = listOf(
                    MeterRow("jupiter", "Jupiter", "72", "72%"),
                    MeterRow("phoenix", "Phoenix", "34", "34%", mark = "50", pattern = Pattern.Hatch),
                ),
            )
            Column(verticalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                Gauge(value = "78", label = "Health", tone = GaugeTone.Pass, text = "78%")
                Gauge(value = "42", label = "Margin", before = "26", tone = GaugeTone.Review, text = "42%")
                Gauge(value = "18", label = "Buffer", tone = GaugeTone.Stop, text = "18%")
            }

            HorizontalDivider()
            SectionHeading("Explain and sheet")
            Explain(
                term = "Time lock",
                definition = "Wait period between approval and execution.",
            )
            ExplainCard(
                title = "Simulated as vault",
                definition = "Transaction effects were simulated on-device from the vault authority.",
            )
            SheetSurface(
                modifier = Modifier.fillMaxWidth(),
                title = "Proposal 14",
                meta = "2 of 3",
                heading = "Transfer 2,500 USDC to Operations",
                onClose = {},
                inline = true,
            ) {
                Text(
                    text = "Both RPC endpoints returned identical account bytes.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun HoldStatesGallery() {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
        ) {
            SectionHeading("Approve hold states")
            HoldFace(verb = HoldVerb.Approve, objectName = "proposal 3", phase = HoldPhase.Idle)
            HoldFace(verb = HoldVerb.Approve, objectName = "proposal 3", phase = HoldPhase.Holding, progress = 0.45f)
            HoldFace(verb = HoldVerb.Approve, objectName = "proposal 3", phase = HoldPhase.Done, progress = 1f)

            HorizontalDivider()
            SectionHeading("Danger hold states")
            HoldFace(verb = HoldVerb.Reject, objectName = "proposal 3", phase = HoldPhase.Idle, danger = true)
            HoldFace(verb = HoldVerb.Reject, objectName = "proposal 3", phase = HoldPhase.Holding, progress = 0.6f, danger = true)

            HorizontalDivider()
            SectionHeading("Acknowledgement gate")
            AckGate(verb = HoldVerb.Approve, objectName = "proposal 9", onConfirm = {}, initiallyChecked = false)
            AckGate(verb = HoldVerb.Approve, objectName = "proposal 9", onConfirm = {}, initiallyChecked = true)

            HorizontalDivider()
            SectionHeading("Unacknowledgeable stops")
            NothingToSign(NothingReason.Endpoints)
            NothingToSign(NothingReason.ExecuteCheck)
        }
    }
}
