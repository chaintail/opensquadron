package com.opensquadron.app.ui.kit

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.FlowRowScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import kotlinx.coroutines.delay

enum class TagTone { Pass, Review, Stop, Machine, You, Ink, Muted }

/** Fixed product tags whose labels never change. */
enum class TagId(val text: String, val tone: TagTone) {
    OnChain("On-chain", TagTone.Ink),
    Policy("Policy", TagTone.Machine),
    SimulatedAsVault("Simulated as vault", TagTone.Pass),
    NotSimulated("Not simulated", TagTone.Review),
    Contradicted("Contradicted", TagTone.Stop),
    RequestSimulated("Request simulated", TagTone.Pass),
    FillByKeeper("Fill by keeper", TagTone.Ink),
    ExecuteCheckPassed("Execute check passed", TagTone.Pass),
    ExecuteCheckFailed("Execute check failed", TagTone.Stop),
    Experimental("Experimental", TagTone.Review),
    Stale("Stale", TagTone.Muted),
    Agent("Agent", TagTone.Machine),
}

/** Verdict tones carry a glyph, so colour is never the only signal. */
fun toneGlyph(tone: TagTone): Glyph? = when (tone) {
    TagTone.Pass -> Glyph.Check
    TagTone.Review -> Glyph.Bang
    TagTone.Stop -> Glyph.X
    else -> null
}

/** A fixed tag by id. */
@Composable
fun Tag(id: TagId, modifier: Modifier = Modifier) = ToneTag(tone = id.tone, text = id.text, modifier = modifier)

/**
 * Non-interactive status tag styled with Material 3 chip geometry (`MaterialTheme.shapes.small`,
 * `labelMedium`) and semantic container/onContainer colour roles.
 */
@Composable
fun ToneTag(tone: TagTone, text: String, modifier: Modifier = Modifier, glyph: Glyph? = toneGlyph(tone)) {
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val (container, content) = when (tone) {
        TagTone.Pass -> semantic.positiveContainer to semantic.onPositiveContainer
        TagTone.Review -> semantic.warningContainer to semantic.onWarningContainer
        TagTone.Stop -> scheme.errorContainer to scheme.onErrorContainer
        TagTone.Machine -> scheme.tertiaryContainer to scheme.onTertiaryContainer
        TagTone.You -> scheme.primaryContainer to scheme.onPrimaryContainer
        TagTone.Ink -> Color.Transparent to scheme.onSurface
        TagTone.Muted -> Color.Transparent to scheme.onSurfaceVariant
    }
    val border = when (tone) {
        TagTone.Ink -> BorderStroke(1.dp, scheme.outline)
        TagTone.Muted -> BorderStroke(1.dp, scheme.outlineVariant)
        else -> null
    }
    StatusBadgeSurface(
        text = text,
        container = container,
        content = content,
        border = border,
        glyph = glyph,
        tabular = false,
        modifier = modifier,
    )
}

@Composable
private fun StatusBadgeSurface(
    text: String,
    container: Color,
    content: Color,
    border: BorderStroke?,
    glyph: Glyph?,
    tabular: Boolean,
    modifier: Modifier,
) {
    val baseStyle = MaterialTheme.typography.labelMedium
    val style = if (tabular) baseStyle.tabular() else baseStyle
    Surface(
        modifier = modifier.heightIn(min = 28.dp),
        shape = MaterialTheme.shapes.small,
        color = container,
        contentColor = content,
        border = border,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = OsSpacing.sm, vertical = OsSpacing.xs),
            horizontalArrangement = Arrangement.spacedBy(OsSpacing.xs),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (glyph != null) {
                KitGlyph(glyph, Modifier.size(16.dp), tint = content)
            }
            Text(
                text = text,
                style = style,
                color = content,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** Tags and chips in a row that wraps, spaced by `OsSpacing.sm`. Never a separator dot. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TagRow(modifier: Modifier = Modifier, content: @Composable FlowRowScope.() -> Unit) {
    FlowRow(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        verticalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        content = content,
    )
}

/** The keeper pair, side by side: "Request simulated" then "Fill by keeper". */
@Composable
fun KeeperTags(modifier: Modifier = Modifier) {
    Row(
        modifier,
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Tag(TagId.RequestSimulated)
        Tag(TagId.FillByKeeper)
    }
}

/**
 * Verdict chip: "Pass", "Review" or "Stop" with its glyph first.
 * [verdict] is a contract `FindingVerdict` value: "pass", "review" or "stop".
 */
@Composable
fun VerdictChip(verdict: String, modifier: Modifier = Modifier) {
    val (tone, word) = when (verdict) {
        "pass" -> TagTone.Pass to "Pass"
        "review" -> TagTone.Review to "Review"
        "stop" -> TagTone.Stop to "Stop"
        else -> return
    }
    ToneTag(tone = tone, text = word, modifier = modifier)
}

enum class CheckTone { Pass, Review, Stop, None }

/**
 * Compact status indicator with an icon and short label ("Known address", "Price −0.4%").
 */
@Composable
fun CheckChip(text: String, modifier: Modifier = Modifier, tone: CheckTone = CheckTone.Pass) {
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val (glyph, iconTint, textTint) = when (tone) {
        CheckTone.Pass -> Triple(Glyph.Check, semantic.positive, scheme.onSurfaceVariant)
        CheckTone.Review -> Triple(Glyph.Bang, semantic.warning, semantic.warning)
        CheckTone.Stop -> Triple(Glyph.X, scheme.error, scheme.error)
        CheckTone.None -> Triple(Glyph.Dash, scheme.onSurfaceVariant, scheme.onSurfaceVariant)
    }
    Row(
        modifier,
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.xs),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KitGlyph(glyph, Modifier.size(16.dp), tint = iconTint)
        Text(
            text = Fmt.keepUnits(text),
            style = MaterialTheme.typography.bodySmall.tabular(),
            color = textTint,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** Provider names on chips, by contract `Source` value. */
fun sourceName(source: String): String = when (source) {
    "chain" -> "Chain"
    "coingecko" -> "Coingecko"
    "cmc" -> "CMC"
    "pyth" -> "Pyth"
    "jupiter" -> "Jupiter"
    "dexscreener" -> "DexScreener"
    "percolator" -> "Percolator"
    "phoenix" -> "Phoenix"
    else -> source
}

private enum class ChipTone { Plain, Old, You, Pass }

@Composable
private fun ReadingBadge(text: String, tone: ChipTone, glyph: Glyph?, modifier: Modifier) {
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val (container, content, border) = when (tone) {
        ChipTone.Plain -> Triple(Color.Transparent, scheme.onSurfaceVariant, BorderStroke(1.dp, scheme.outlineVariant))
        ChipTone.Old -> Triple(semantic.warningContainer, semantic.onWarningContainer, null)
        ChipTone.You -> Triple(scheme.primaryContainer, scheme.onPrimaryContainer, null)
        ChipTone.Pass -> Triple(semantic.positiveContainer, semantic.onPositiveContainer, null)
    }
    StatusBadgeSurface(
        text = text,
        container = container,
        content = content,
        border = border,
        glyph = glyph,
        tabular = true,
        modifier = modifier,
    )
}

/**
 * Provider and age, "Pyth 4 s". After [freshMs], or when marked stale, shifts to the warning
 * container with a warning icon and "old".
 */
@Composable
fun SourceChip(
    source: String,
    observedAtMs: Long,
    nowMs: Long,
    freshMs: Long,
    modifier: Modifier = Modifier,
    sourceAtMs: Long? = null,
    stale: Boolean = false,
) {
    val at = sourceAtMs ?: observedAtMs
    val elapsed = (nowMs - at).coerceAtLeast(0)
    val old = stale || elapsed > freshMs
    val text = "${sourceName(source)}${Fmt.NBSP}${Fmt.age(elapsed)}${if (old) "${Fmt.NBSP}old" else ""}"
    ReadingBadge(
        text = text,
        tone = if (old) ChipTone.Old else ChipTone.Plain,
        glyph = if (old) Glyph.Bang else null,
        modifier = modifier,
    )
}

/** Milliseconds until the next whole second of a countdown, so every chip ticks on the same beat. */
private fun untilNextTick(remaining: Long): Long {
    val r = remaining % 1000
    return if (r <= 0) 1000 else r
}

/**
 * "Unlocks in 0:42" in `primaryContainer`, then "Ready to execute" in `positiveContainer`.
 * Uses tabular figures so digits never shift width as the countdown ticks. Pass [nowMs] for a
 * still frame.
 */
@Composable
fun CountdownChip(executableAtMs: Long, modifier: Modifier = Modifier, nowMs: Long? = null) {
    var clock by remember { mutableLongStateOf(nowMs ?: System.currentTimeMillis()) }
    LaunchedEffect(executableAtMs, nowMs) {
        if (nowMs != null) return@LaunchedEffect
        while (true) {
            val n = System.currentTimeMillis()
            clock = n
            val left = executableAtMs - n
            if (left <= 0) break
            delay(untilNextTick(left))
        }
    }
    val left = executableAtMs - (nowMs ?: clock)
    if (left <= 0) {
        ReadingBadge(text = "Ready to execute", tone = ChipTone.Pass, glyph = Glyph.Check, modifier = modifier)
    } else {
        ReadingBadge(
            text = "Unlocks in${Fmt.NBSP}${Fmt.countdown(left)}",
            tone = ChipTone.You,
            glyph = Glyph.Clock,
            modifier = modifier,
        )
    }
}

/**
 * Settlement state of a keeper request, by contract `Settlement.state`: "Waiting for keeper",
 * "Filled", "Refund pending", "Refunded", "Failed". Positive styling is for "Filled" only.
 */
@Composable
fun SettlementChip(state: String, modifier: Modifier = Modifier) {
    when (state) {
        "pending" -> ToneTag(TagTone.Muted, "Waiting for keeper", modifier, glyph = Glyph.Clock)
        "filled" -> ToneTag(TagTone.Pass, "Filled", modifier)
        "refundPending" -> ToneTag(TagTone.Review, "Refund pending", modifier)
        "refunded" -> ToneTag(TagTone.Muted, "Refunded", modifier)
        "failed" -> ToneTag(TagTone.Stop, "Failed", modifier)
    }
}

/**
 * Stock Material 3 `FilterChip` with default shape, ripple, selected checkmark and 48 dp touch
 * target. An optional [count] renders in tabular figures beside the label.
 */
@Composable
fun FilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    count: Int? = null,
) {
    androidx.compose.material3.FilterChip(
        selected = selected,
        onClick = onClick,
        modifier = modifier,
        leadingIcon = if (selected) {
            { KitGlyph(Glyph.Check, Modifier.size(FilterChipDefaults.IconSize)) }
        } else {
            null
        },
        label = {
            Row(
                horizontalArrangement = Arrangement.spacedBy(OsSpacing.xs),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(text = label, maxLines = 1, softWrap = false)
                if (count != null) {
                    Text(
                        text = count.toString(),
                        style = MaterialTheme.typography.labelMedium.tabular(),
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        },
    )
}
