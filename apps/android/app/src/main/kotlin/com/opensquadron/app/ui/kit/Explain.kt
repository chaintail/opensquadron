package com.opensquadron.app.ui.kit

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsElevation
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

/*
 * Dotted-explain. A term that needs an explanation carries a dotted underline (1.5 dp,
 * `OsColor.Text.muted`, 3 dp below the baseline); the explanation lives behind it, never on the
 * screen. A tap opens a sheet with the term as its placard and the one-line definition. While the
 * sheet is open the dots take `OsColor.You.base`.
 */

/** Gap between the baseline and the dots: twice the dot stroke, 3 dp. */
private val UNDERLINE_GAP = OsStroke.emphasis * 2

/** Draws dots under the characters [start] until [end] of a laid-out text, line by line. */
private fun DrawScope.dottedUnder(layout: TextLayoutResult, start: Int, end: Int, color: Color) {
    if (end <= start) return
    val stroke = OsStroke.emphasis.toPx()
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
        if (x1 > x0) drawLine(color, Offset(x0, y), Offset(x1, y), strokeWidth = stroke, cap = StrokeCap.Round, pathEffect = dots)
    }
}

/** The definition as shown in the sheet or the card: one or two short lines in `OsType.body`. */
@Composable
private fun Definition(text: String) {
    Text(text = Fmt.keepUnits(text), style = roleStyle(OsType.body), color = OsColor.Text.primary)
}

/**
 * A term on its own (a label, a row name): the text with dots, in a hit area at least 48 dp tall.
 * [title] is the placard over the definition; it defaults to the term.
 */
@Composable
fun Explain(
    term: String,
    definition: String,
    modifier: Modifier = Modifier,
    title: String? = null,
    style: TextStyle = roleStyle(OsType.body),
    color: Color = OsColor.Text.primary,
) {
    var open by remember { mutableStateOf(false) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val head = title ?: term
    val interaction = remember { MutableInteractionSource() }
    Box(
        modifier
            .heightIn(min = OsLayout.touchTarget)
            .widthIn(min = OsLayout.touchTarget)
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClickLabel = head) { open = true },
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(
            text = term,
            modifier = Modifier.drawBehind {
                layout?.let { dottedUnder(it, 0, term.length, if (open) OsColor.You.base else OsColor.Text.muted) }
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
 * A sentence with dotted terms inside it: "Executes after the time lock", with "time lock" dotted.
 * Each term opens its own sheet. A term inside a sentence is as tall as its line; where a term
 * stands alone (a label, a row name), use [Explain], which keeps the 48 dp hit area.
 */
@Composable
fun ExplainText(
    spans: List<ExplainSpan>,
    modifier: Modifier = Modifier,
    style: TextStyle = roleStyle(OsType.body),
    color: Color = OsColor.Text.primary,
) {
    var open by remember { mutableIntStateOf(-1) }
    // The last term opened keeps its words in the sheet while the sheet closes.
    var shown by remember { mutableIntStateOf(-1) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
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
            built.second.forEach { (i, s, e) -> dottedUnder(l, s, e, if (open == i) OsColor.You.base else OsColor.Text.muted) }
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

/** The definition drawn as a card, for still renders and wide layouts: placard head, then the lines. */
@Composable
fun ExplainCard(title: String, definition: String, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(OsRadius.md)
    Column(
        modifier
            .widthIn(max = OsLayout.readingMax)
            .osShadow(OsElevation.lift, OsRadius.md)
            .clip(shape)
            .background(OsColor.Surface.raised)
            .border(OsStroke.hairline, OsColor.Line.subtle, shape)
            .padding(horizontal = OsSpace.step3, vertical = OsSpace.step3),
    ) {
        Text(
            text = title.forRole(OsType.placard),
            modifier = Modifier.padding(bottom = OsSpace.step1),
            style = roleStyle(OsType.placard),
            color = OsColor.Text.secondary,
            maxLines = 1,
            softWrap = false,
        )
        Text(text = Fmt.keepUnits(definition), style = roleStyle(OsType.bodySmall), color = OsColor.Text.primary)
    }
}
