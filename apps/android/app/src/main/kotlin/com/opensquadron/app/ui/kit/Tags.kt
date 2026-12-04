package com.opensquadron.app.ui.kit

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.FlowRowScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import kotlinx.coroutines.delay
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsFont
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType
import opensquadron.ui.tokens.OsTypeRole

enum class TagTone { Pass, Review, Stop, Machine, You, Ink, Muted }

/** The fixed tags of docs/design/screens/cut1/README.md, "Tags and chips". Their text never changes. */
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

/** A glyph sized to the em of a type role, so it grows with the font scale like the text beside it. */
@Composable
private fun emOf(role: OsTypeRole): Dp = with(LocalDensity.current) { roleStyle(role).fontSize.toDp() }

/** A fixed tag by id. */
@Composable
fun Tag(id: TagId, modifier: Modifier = Modifier) = ToneTag(tone = id.tone, text = id.text, modifier = modifier)

/**
 * A tag in a tone with its own word, for words a screen spec lists (settlement states, roles).
 * `OsLayout.tagHeight` tall, pill, upper case `OsType.tag`; wash of its hue behind the hue's text,
 * or an outline for ink and muted. [glyph] defaults to the tone's glyph; pass null for none.
 */
@Composable
fun ToneTag(tone: TagTone, text: String, modifier: Modifier = Modifier, glyph: Glyph? = toneGlyph(tone)) {
    val shape = RoundedCornerShape(OsRadius.pill)
    val (wash, ink) = when (tone) {
        TagTone.Pass -> OsColor.Verdict.passWash to OsColor.Verdict.pass
        TagTone.Review -> OsColor.Verdict.reviewWash to OsColor.Verdict.review
        TagTone.Stop -> OsColor.Verdict.stopWash to OsColor.Verdict.stop
        TagTone.Machine -> OsColor.Machine.wash to OsColor.Machine.base
        TagTone.You -> OsColor.You.wash to OsColor.You.base
        TagTone.Ink -> Color.Transparent to OsColor.Text.primary
        TagTone.Muted -> Color.Transparent to OsColor.Text.muted
    }
    val outline = when (tone) {
        TagTone.Ink -> OsColor.Text.primary
        TagTone.Muted -> OsColor.Line.strong
        else -> null
    }
    Row(
        modifier
            .heightIn(min = OsLayout.tagHeight)
            .clip(shape)
            .background(wash)
            .then(if (outline != null) Modifier.border(OsStroke.hairline, outline, shape) else Modifier)
            .padding(horizontal = OsSpace.step2),
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (glyph != null) KitGlyph(glyph, Modifier.size(emOf(OsType.tag)), tint = ink)
        Text(text = text.forRole(OsType.tag), style = roleStyle(OsType.tag), color = ink, maxLines = 1, softWrap = false)
    }
}

/** Tags and chips in a row that wraps, `OsSpace.step2` apart. Never a separator dot. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TagRow(modifier: Modifier = Modifier, content: @Composable FlowRowScope.() -> Unit) {
    FlowRow(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step2),
        verticalArrangement = Arrangement.spacedBy(OsSpace.step2),
        content = content,
    )
}

/** The keeper pair, side by side: "Request simulated" then "Fill by keeper". */
@Composable
fun KeeperTags(modifier: Modifier = Modifier) {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(OsSpace.step2), verticalAlignment = Alignment.CenterVertically) {
        Tag(TagId.RequestSimulated)
        Tag(TagId.FillByKeeper)
    }
}

/**
 * Verdict chip (docs/design/screens/cut23/README.md): "Pass", "Review" or "Stop" with its glyph first.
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
 * A mark and a short word for the foot of a flight strip ("Known address", "Price −0.4%"):
 * pass a dot, review a square, stop a diamond, none a ring. `OsType.monoSmall`.
 */
@Composable
fun CheckChip(text: String, modifier: Modifier = Modifier, tone: CheckTone = CheckTone.Pass) {
    val ink = when (tone) {
        CheckTone.Pass, CheckTone.None -> OsColor.Text.secondary
        CheckTone.Review -> OsColor.Verdict.review
        CheckTone.Stop -> OsColor.Verdict.stop
    }
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(OsSpace.step1), verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.size(OsSpace.step2)) {
            when (tone) {
                CheckTone.Pass -> drawCircle(OsColor.Verdict.pass)
                CheckTone.Review -> drawRoundRect(OsColor.Verdict.review, cornerRadius = CornerRadius(OsStroke.hairline.toPx()))
                CheckTone.Stop -> rotate(45f) { drawRoundRect(OsColor.Verdict.stop, cornerRadius = CornerRadius(OsStroke.hairline.toPx())) }
                CheckTone.None -> {
                    val w = OsStroke.gate.toPx()
                    drawCircle(OsColor.Text.muted, radius = (size.minDimension - w) / 2f, style = Stroke(width = w))
                }
            }
        }
        Text(text = Fmt.keepUnits(text), style = roleStyle(OsType.monoSmall), color = ink, maxLines = 1, softWrap = false)
    }
}

/** Provider names on chips (docs/design/screens/cut23/README.md, "Reading chip"), by contract `Source` value. */
fun sourceName(source: String): String = when (source) {
    "chain" -> "Chain"
    "coingecko" -> "Coingecko"
    "cmc" -> "CMC"
    "pyth" -> "Pyth"
    "jupiter" -> "Jupiter"
    "percolator" -> "Percolator"
    "phoenix" -> "Phoenix"
    else -> source
}

private enum class ChipTone { Plain, Old, You, Pass }

/** The outlined mono chip behind source and countdown chips: `OsLayout.tagHeight`, pill, `OsType.monoSmall`. */
@Composable
private fun MonoChip(text: String, tone: ChipTone, glyph: Glyph?, modifier: Modifier) {
    val shape = RoundedCornerShape(OsRadius.pill)
    val ink = when (tone) {
        ChipTone.Plain -> OsColor.Text.muted
        ChipTone.Old -> OsColor.Verdict.review
        ChipTone.You -> OsColor.You.base
        ChipTone.Pass -> OsColor.Verdict.pass
    }
    // The web kit mixes the hue into the hairline at 45%.
    val edge = when (tone) {
        ChipTone.Plain -> OsColor.Line.subtle
        ChipTone.Old -> lerp(OsColor.Line.subtle, OsColor.Verdict.review, 0.45f)
        ChipTone.You -> lerp(OsColor.Line.subtle, OsColor.You.base, 0.45f)
        ChipTone.Pass -> Color.Transparent
    }
    Row(
        modifier
            .heightIn(min = OsLayout.tagHeight)
            .clip(shape)
            .background(if (tone == ChipTone.Pass) OsColor.Verdict.passWash else Color.Transparent)
            .border(OsStroke.hairline, edge, shape)
            .padding(horizontal = OsSpace.step2),
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (glyph != null) KitGlyph(glyph, Modifier.size(emOf(OsType.monoSmall)), tint = ink)
        Text(text = text, style = roleStyle(OsType.monoSmall), color = ink, maxLines = 1, softWrap = false)
    }
}

/**
 * Provider and age, "Pyth 4 s". After [freshMs], or when the reading is marked stale, it turns the
 * review colour with the ! glyph and adds "old": "Pyth 2 min old". [source] is a contract `Source`
 * value; the times are a `Reading`'s `sourceAt` (when present) or `observedAt`, in Unix ms.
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
    MonoChip(text = text, tone = if (old) ChipTone.Old else ChipTone.Plain, glyph = if (old) Glyph.Bang else null, modifier = modifier)
}

/** Milliseconds until the next whole second of a countdown, so every chip ticks on the same beat. */
private fun untilNextTick(remaining: Long): Long {
    val r = remaining % 1000
    return if (r <= 0) 1000 else r
}

/**
 * "Unlocks in 0:42" in the you colour, then "Ready to execute" in the pass colour. Ticks once a
 * second on the second boundary of the remaining time; digits are tabular so the chip never
 * changes width. Pass [nowMs] for a still frame.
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
        MonoChip(text = "Ready to execute", tone = ChipTone.Pass, glyph = Glyph.Check, modifier = modifier)
    } else {
        MonoChip(text = "Unlocks in${Fmt.NBSP}${Fmt.countdown(left)}", tone = ChipTone.You, glyph = Glyph.Clock, modifier = modifier)
    }
}

/**
 * Settlement state of a keeper request, by contract `Settlement.state`: "Waiting for keeper",
 * "Filled", "Refund pending", "Refunded", "Failed". The pass colour is for "Filled" only.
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
 * A filter chip: 36 dp visible inside a 48 dp hit area, pill, ink when [selected]. An optional
 * [count] follows the word in `OsType.monoSmall`.
 */
@Composable
fun FilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    count: Int? = null,
) {
    val interaction = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(OsRadius.pill)
    val ink = if (selected) OsColor.Text.inverse else OsColor.Text.secondary
    Box(
        modifier
            .heightIn(min = OsLayout.touchTarget)
            .toggleable(value = selected, interactionSource = interaction, indication = null, role = Role.Checkbox, onValueChange = { onClick() }),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier
                .height(OsLayout.chipHeight)
                .pressScale(interaction)
                .clip(shape)
                .background(if (selected) OsColor.Text.primary else OsColor.Surface.raised)
                .border(OsStroke.hairline, if (selected) OsColor.Text.primary else OsColor.Line.strong, shape)
                .padding(horizontal = OsSpace.step3),
            horizontalArrangement = Arrangement.spacedBy(OsSpace.step1),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(text = label, style = roleStyle(OsType.label).copy(fontSize = OsFont.Size.sm), color = ink, maxLines = 1, softWrap = false)
            if (count != null) {
                Text(text = count.toString(), style = roleStyle(OsType.monoSmall), color = ink.copy(alpha = 0.75f), maxLines = 1, softWrap = false)
            }
        }
    }
}
