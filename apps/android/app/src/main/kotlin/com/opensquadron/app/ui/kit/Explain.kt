package com.opensquadron.app.ui.kit

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.dp
import com.opensquadron.app.shell.theme.OsSpacing

private val DOT_STROKE = 1.5.dp
private val UNDERLINE_GAP = 3.dp

/** Draws dots under the characters [start] until [end] of a laid-out text, line by line. */
private fun DrawScope.dottedUnder(layout: TextLayoutResult, start: Int, end: Int, color: Color) {
    if (end <= start) return
    val stroke = DOT_STROKE.toPx()
    val gap = UNDERLINE_GAP.toPx()
    val dots = PathEffect.dashPathEffect(floatArrayOf(0.01f, stroke * 2f), 0f)
    val first = layout.getLineForOffset(start)
    val last = layout.getLineForOffset(end - 1)
    for (line in first..last) {
        val a = if (line == first) layout.getHorizontalPosition(start, usePrimaryDirection = true) else layout.getLineLeft(line)
        val b = if (line == last) layout.getHorizontalPosition(end, usePrimaryDirection = true) else layout.getLineRight(line)
        val y = layout.getLineBaseline(line) + gap
        val x0 = minOf(a, b) + stroke / 2f
        val x1 = maxOf(a, b) - stroke / 2f
        if (x1 > x0) {
            drawLine(color, Offset(x0, y), Offset(x1, y), strokeWidth = stroke, cap = StrokeCap.Round, pathEffect = dots)
        }
    }
}

@Composable
private fun Definition(text: String) {
    Text(
        text = Fmt.keepUnits(text),
        style = MaterialTheme.typography.bodyLarge,
        color = MaterialTheme.colorScheme.onSurface,
    )
}

/**
 * A term on its own with a dotted underline in a 48 dp touch target; tapping opens a Material 3
 * `ModalBottomSheet` ([OsSheet]) explaining the term.
 */
@Composable
fun Explain(
    term: String,
    definition: String,
    modifier: Modifier = Modifier,
    title: String? = null,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    color: Color = MaterialTheme.colorScheme.onSurface,
) {
    var open by remember { mutableStateOf(false) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val head = title ?: term
    val scheme = MaterialTheme.colorScheme
    val dotColor = if (open) scheme.primary else scheme.onSurfaceVariant
    Box(
        modifier
            .heightIn(min = OsSpacing.touchTarget)
            .widthIn(min = OsSpacing.touchTarget)
            .clickable(role = Role.Button, onClickLabel = head) { open = true },
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(
            text = term,
            modifier = Modifier.drawBehind {
                layout?.let { dottedUnder(it, 0, term.length, dotColor) }
            },
            style = style,
            color = color,
            onTextLayout = { layout = it },
        )
    }
    OsSheet(open = open, onClose = { open = false }, label = head, title = head) { Definition(definition) }
}

/** One piece of an [ExplainText]: plain words, or a term with its definition. */
sealed interface ExplainSpan {
    data class Words(val text: String) : ExplainSpan
    data class Term(val term: String, val definition: String, val title: String? = null) : ExplainSpan
}

/**
 * A sentence with dotted terms inside it ("Executes after the time lock"). Each term opens its
 * own Material 3 sheet. For a standalone label, use [Explain] for a 48 dp hit target.
 */
@Composable
fun ExplainText(
    spans: List<ExplainSpan>,
    modifier: Modifier = Modifier,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    color: Color = MaterialTheme.colorScheme.onSurface,
) {
    var open by remember { mutableIntStateOf(-1) }
    var shown by remember { mutableIntStateOf(-1) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val scheme = MaterialTheme.colorScheme
    val built = remember(spans) {
        val ranges = mutableListOf<Triple<Int, Int, Int>>()
        val text = buildAnnotatedString {
            spans.forEachIndexed { i, span ->
                when (span) {
                    is ExplainSpan.Words -> append(Fmt.keepUnits(span.text))
                    is ExplainSpan.Term -> {
                        val start = length
                        withLink(
                            LinkAnnotation.Clickable(tag = "explain-$i") {
                                shown = i
                                open = i
                            },
                        ) { append(span.term) }
                        ranges += Triple(i, start, length)
                    }
                }
            }
        }
        text to ranges.toList()
    }
    Text(
        text = built.first,
        modifier = modifier.drawBehind {
            val l = layout ?: return@drawBehind
            built.second.forEach { (i, s, e) ->
                dottedUnder(l, s, e, if (open == i) scheme.primary else scheme.onSurfaceVariant)
            }
        },
        style = style,
        color = color,
        onTextLayout = { layout = it },
    )
    val term = spans.getOrNull(shown) as? ExplainSpan.Term
    val head = term?.let { it.title ?: it.term }.orEmpty()
    OsSheet(open = open >= 0 && term != null, onClose = { open = -1 }, label = head, title = head) {
        if (term != null) Definition(term.definition)
    }
}

/** Stock Material 3 `OutlinedCard` showing a term title and definition. */
@Composable
fun ExplainCard(title: String, definition: String, modifier: Modifier = Modifier) {
    OutlinedCard(modifier = modifier.widthIn(max = OsSpacing.dialogMaxWidth)) {
        Column(
            modifier = Modifier.padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.xs),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                softWrap = false,
            )
            Text(
                text = Fmt.keepUnits(definition),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
