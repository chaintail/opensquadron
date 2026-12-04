package com.opensquadron.app.ui.kit

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import kotlin.math.roundToInt
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsElevation
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsMotion
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

/** Share of the window height a sheet may take. */
private const val SHEET_MAX_HEIGHT = 0.92f

/** A drag past this share of the sheet's height closes it. */
private const val DRAG_CLOSE_SHARE = 0.25f

/** A release faster than this many dp per ms closes it (the web kit's 0.5 px/ms). */
private const val DRAG_CLOSE_DP_PER_MS = 0.5f

/** The centred dialog of wide windows starts at this scale. */
private const val DIALOG_FROM_SCALE = 0.96f
private const val DIALOG_TO_SCALE = 0.97f

/**
 * The sheet panel as drawn: grab handle (phones), head with the placard [title], [meta] in mono and
 * a close button, one [heading] line, then the body. [inline] draws it in place with a full border,
 * for still renders. [grab] is the drag modifier the modal sheet hangs on the handle.
 */
@Composable
fun SheetSurface(
    modifier: Modifier = Modifier,
    title: String? = null,
    meta: String? = null,
    heading: String? = null,
    onClose: (() -> Unit)? = null,
    inline: Boolean = false,
    shape: Shape = RoundedCornerShape(OsRadius.lg),
    grab: Modifier? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .osShadow(OsElevation.lift, OsRadius.lg)
            .clip(shape)
            .background(OsColor.Surface.raised)
            .then(if (inline) Modifier.border(OsStroke.hairline, OsColor.Line.subtle, shape) else Modifier)
            .then(if (inline) Modifier else Modifier.windowInsetsPadding(WindowInsets.navigationBars.only(WindowInsetsSides.Bottom)).imePadding())
            .padding(start = OsLayout.gutter, end = OsLayout.gutter, top = OsSpace.step2, bottom = OsSpace.step4),
    ) {
        if (grab != null) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(OsSpace.step5)
                    .then(grab),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    Modifier
                        .size(width = OsSpace.step6, height = OsSpace.step1)
                        .clip(RoundedCornerShape(OsSpace.step1 / 2))
                        .background(OsColor.Line.strong),
                )
            }
        }
        if (title != null || meta != null || onClose != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = OsLayout.touchTarget),
                horizontalArrangement = Arrangement.spacedBy(OsSpace.step2),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (title != null) {
                    Text(text = title.forRole(OsType.placard), style = roleStyle(OsType.placard), color = OsColor.Text.primary, maxLines = 1, softWrap = false)
                }
                if (meta != null) {
                    Text(text = meta, style = roleStyle(OsType.mono), color = OsColor.Text.muted, maxLines = 1, softWrap = false)
                }
                Spacer(Modifier.weight(1f))
                if (onClose != null) {
                    // The glyph's edge lines up with the gutter; the hit area reaches past it.
                    OsIconButton(
                        glyph = Glyph.Close,
                        label = "Close",
                        onClick = onClose,
                        modifier = Modifier.offset(x = (OsLayout.touchTarget - OsLayout.icon) / 2),
                    )
                }
            }
        }
        if (heading != null) {
            Text(
                text = Fmt.keepUnits(heading),
                modifier = Modifier.padding(top = OsSpace.step1),
                style = roleStyle(OsType.heading),
                color = OsColor.Text.primary,
                maxLines = 2,
            )
        }
        Column(
            Modifier
                .padding(top = OsSpace.step3)
                .weight(1f, fill = false)
                .verticalScroll(rememberScrollState()),
            content = content,
        )
    }
}

/**
 * A modal sheet: on phones from the bottom edge, full width, top corners `OsRadius.lg`, at most 92%
 * of the window height; from `OsLayout.desktopMin` a centred dialog `OsLayout.readingMax` wide.
 *
 * Motion: opacity leads by 40 ms, then a 24 dp rise over `OsMotion.sheetMs` (the dialog scales from
 * 0.96); closing falls 12 dp over `OsMotion.exitMs`. The grab handle drags the sheet at any time,
 * also mid-rise: release past a quarter of its height or faster than 0.5 dp/ms closes it with the
 * finger's speed carried into the close, otherwise it settles back from where it is. With reduce
 * motion the movement becomes fades of the same length.
 *
 * [onClose] asks the caller to set [open] to false; the sheet stays on screen until the exit has run.
 * While [dismissible] is false (a wallet or a send in flight) back, the scrim and the drag do nothing.
 * [label] names the pane for accessibility: "Sign proposal 3".
 */
@Composable
fun OsSheet(
    open: Boolean,
    onClose: () -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    title: String? = null,
    meta: String? = null,
    heading: String? = null,
    dismissible: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    var shown by remember { mutableStateOf(open) }
    LaunchedEffect(open) { if (open) shown = true }
    if (!shown) return
    val canDismiss by rememberUpdatedState(dismissible)
    val close by rememberUpdatedState(onClose)
    Dialog(
        onDismissRequest = { if (canDismiss) close() },
        properties = DialogProperties(
            dismissOnBackPress = dismissible,
            dismissOnClickOutside = false,
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        // The kit draws its own scrim and motion; the window adds neither.
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            window?.setDimAmount(0f)
            window?.setWindowAnimations(0)
        }
        SheetWindow(
            open = open,
            dismissible = dismissible,
            onClose = { if (canDismiss) close() },
            onGone = { shown = false },
            label = label,
            modifier = modifier,
            title = title,
            meta = meta,
            heading = heading,
            content = content,
        )
    }
}

@Composable
private fun SheetWindow(
    open: Boolean,
    dismissible: Boolean,
    onClose: () -> Unit,
    onGone: () -> Unit,
    label: String,
    modifier: Modifier,
    title: String?,
    meta: String?,
    heading: String?,
    content: @Composable ColumnScope.() -> Unit,
) {
    val density = LocalDensity.current
    val reduce = rememberReduceMotion()
    val wide = LocalConfiguration.current.screenWidthDp.dp >= OsLayout.desktopMin
    val rise = with(density) { OsSpace.step5.toPx() }
    val fall = with(density) { OsSpace.step3.toPx() }
    val moves = !reduce
    val ease = OsMotion.Ease.out

    val scrim = remember { Animatable(0f) }
    val fade = remember { Animatable(0f) }
    val offset = remember { Animatable(if (moves && !wide) rise else 0f) }
    val scale = remember { Animatable(if (moves && wide) DIALOG_FROM_SCALE else 1f) }
    var dragClosed by remember { mutableStateOf(false) }
    var panelHeight by remember { mutableIntStateOf(0) }
    val gone by rememberUpdatedState(onGone)
    val scope = rememberCoroutineScope()

    LaunchedEffect(open) {
        if (open) {
            dragClosed = false
            coroutineScope {
                launch { scrim.animateTo(1f, tween(OsMotion.sheetMs - 80, easing = ease)) }
                launch { fade.animateTo(1f, tween(OsMotion.sheetMs - 120, easing = ease)) }
                launch { offset.animateTo(0f, tween(OsMotion.sheetMs, delayMillis = FADE_LEADS_MS, easing = ease)) }
                launch { scale.animateTo(1f, tween(OsMotion.sheetMs, delayMillis = FADE_LEADS_MS, easing = ease)) }
            }
        } else {
            if (!dragClosed) {
                coroutineScope {
                    launch { scrim.animateTo(0f, tween(OsMotion.exitMs, easing = ease)) }
                    launch { fade.animateTo(0f, tween(OsMotion.exitMs - FADE_LEADS_MS, delayMillis = FADE_LEADS_MS, easing = ease)) }
                    if (moves && wide) launch { scale.animateTo(DIALOG_TO_SCALE, tween(OsMotion.exitMs, easing = ease)) }
                    if (moves && !wide) launch { offset.animateTo(offset.value + fall, tween(OsMotion.exitMs, easing = ease)) }
                }
            }
            gone()
        }
    }

    // Drag on the handle: follows the finger down, resists upward at a quarter of the distance.
    var travel by remember { mutableFloatStateOf(0f) }
    val dragState = rememberDraggableState { delta ->
        travel += delta
        val dy = if (travel >= 0f) travel else travel / 4f
        scope.launch { offset.snapTo(dy) }
    }
    val grab = if (!wide && dismissible) {
        Modifier.draggable(
            state = dragState,
            orientation = Orientation.Vertical,
            onDragStarted = {
                offset.stop()
                travel = offset.value
            },
            onDragStopped = { velocity ->
                val height = panelHeight.toFloat()
                val dy = offset.value
                val speed = velocity / 1000f // px per ms
                val fast = speed > DRAG_CLOSE_DP_PER_MS * density.density
                if (height > 0f && (dy > height * DRAG_CLOSE_SHARE || fast)) {
                    val remaining = (height - dy).coerceAtLeast(0f)
                    val ms = (if (speed > 0f) remaining / speed else OsMotion.exitMs.toFloat())
                        .coerceIn(OsMotion.fastMs.toFloat(), OsMotion.exitMs.toFloat()).roundToInt()
                    dragClosed = true
                    launch { scrim.animateTo(0f, tween(ms, easing = LinearEasing)) }
                    launch { fade.animateTo(0f, tween(ms, easing = LinearEasing)) }
                    offset.animateTo(height, tween(ms, easing = ease))
                    onClose()
                } else {
                    offset.animateTo(0f, tween(OsMotion.normalMs, easing = ease))
                }
            },
        )
    } else {
        null
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val maxPanel = maxHeight * SHEET_MAX_HEIGHT
        Box(
            Modifier
                .fillMaxSize()
                .drawBehind { drawRect(OsColor.Text.primary.copy(alpha = SCRIM_ALPHA * scrim.value)) }
                .pointerInput(dismissible) { detectTapGestures { if (dismissible) onClose() } },
        )
        val shape = if (wide) RoundedCornerShape(OsRadius.lg) else RoundedCornerShape(topStart = OsRadius.lg, topEnd = OsRadius.lg)
        SheetSurface(
            modifier = modifier
                .align(if (wide) Alignment.Center else Alignment.BottomCenter)
                .then(if (wide) Modifier.width(OsLayout.readingMax) else Modifier.fillMaxWidth())
                .heightIn(max = maxPanel)
                .onSizeChanged { panelHeight = it.height }
                .graphicsLayer {
                    // Whole pixels, so text does not shimmer while it moves.
                    translationY = offset.value.roundToInt().toFloat()
                    alpha = fade.value
                    scaleX = scale.value
                    scaleY = scale.value
                }
                // Taps on the panel stay on the panel.
                .pointerInput(Unit) { detectTapGestures { } }
                .semantics { paneTitle = label },
            title = title,
            meta = meta,
            heading = heading,
            onClose = if (dismissible) onClose else null,
            shape = shape,
            grab = grab,
            content = content,
        )
    }
}
