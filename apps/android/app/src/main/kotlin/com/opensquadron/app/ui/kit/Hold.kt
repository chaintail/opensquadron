package com.opensquadron.app.ui.kit

import android.os.Build
import android.view.HapticFeedbackConstants
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.isOutOfBounds
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsMotion
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

enum class HoldVerb(internal val word: String) {
    Approve("approve"),
    Reject("reject"),
    Execute("execute"),
    Cancel("cancel"),
}

enum class HoldPhase { Idle, Holding, Done }

data class HoldLabels(
    val idle: String,
    val holding: String,
    val done: String,
    /** The visible verb plus the object: "Hold to approve proposal 3". */
    val accessible: String,
)

/** Labels for a hold button. [anyway] is the acknowledged form, "Hold to approve anyway". */
fun holdLabels(verb: HoldVerb, objectName: String, anyway: Boolean = false): HoldLabels {
    val idle = "Hold to ${verb.word}${if (anyway) " anyway" else ""}"
    return HoldLabels(idle, "Keep holding", "Opening wallet", "Hold to ${verb.word} $objectName".trim())
}

/** Fill fraction 0..1 after [elapsedMs] of a hold lasting [durationMs]. Linear. */
fun holdProgress(elapsedMs: Float, durationMs: Int): Float =
    if (durationMs <= 0) 1f else (elapsedMs / durationMs).coerceIn(0f, 1f)

private val HOLD_KEYS = setOf(Key.Spacebar, Key.Enter, Key.NumPadEnter)

/**
 * The hold button as drawn: ink (stop red when [danger]) with the fill from the leading edge in
 * `OsColor.You.base` (ink on a danger button); done turns it the pass colour with "Opening wallet".
 */
@Composable
private fun HoldSurface(
    labels: HoldLabels,
    phase: HoldPhase,
    progress: () -> Float,
    danger: Boolean,
    enabled: Boolean,
    modifier: Modifier,
) {
    val rest = if (danger) OsColor.Verdict.stop else OsColor.Text.primary
    val face by animateColorAsState(
        targetValue = if (phase == HoldPhase.Done) OsColor.Verdict.pass else rest,
        animationSpec = tween(OsMotion.fastMs, easing = OsMotion.Ease.out),
        label = "hold-face",
    )
    val fill = if (danger) OsColor.Text.primary else OsColor.You.base
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val text = when (phase) {
        HoldPhase.Idle -> labels.idle
        HoldPhase.Holding -> labels.holding
        HoldPhase.Done -> labels.done
    }
    Box(
        modifier
            .fillMaxWidth()
            .height(OsLayout.controlHeight)
            .alpha(if (enabled) 1f else DISABLED_ALPHA)
            .clip(RoundedCornerShape(OsRadius.sm))
            .background(face)
            .drawBehind {
                if (phase != HoldPhase.Done) {
                    val w = size.width * progress()
                    if (w > 0f) drawRect(fill, topLeft = Offset(if (rtl) size.width - w else 0f, 0f), size = Size(w, size.height))
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(OsSpace.step2),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            KitGlyph(if (phase == HoldPhase.Done) Glyph.Check else Glyph.Dart, Modifier.size(OsLayout.iconSmall), tint = OsColor.Text.inverse)
            Text(text = text, style = roleStyle(OsType.label), color = OsColor.Text.inverse, maxLines = 1, softWrap = false)
        }
    }
}

/** The hold button with no behaviour, for still renders: [progress] is drawn as given. */
@Composable
fun HoldFace(
    verb: HoldVerb,
    objectName: String,
    modifier: Modifier = Modifier,
    phase: HoldPhase = HoldPhase.Idle,
    progress: Float = 0f,
    danger: Boolean = false,
    enabled: Boolean = true,
    anyway: Boolean = false,
) {
    val labels = holdLabels(verb, objectName, anyway)
    HoldSurface(
        labels = labels,
        phase = phase,
        progress = { progress },
        danger = danger,
        enabled = enabled,
        modifier = modifier.semantics(mergeDescendants = true) { contentDescription = labels.accessible },
    )
}

/**
 * Hold to confirm: the only way a signature starts. Press-down starts the fill from the leading
 * edge in the same frame and the label reads "Keep holding"; the fill runs linearly over
 * `OsMotion.holdToConfirmMs` ([long]: `OsMotion.holdToConfirmLongMs`, the default for reject).
 * Releasing early, sliding off the button or losing the pointer returns the fill from where it is
 * over `OsMotion.fastMs`. Completion gives one haptic tick, turns the button the pass colour with
 * "Opening wallet" and calls [onConfirm] once. Space or Enter held works the same.
 *
 * The fill is driven by the frame clock, not by an animator, so "Remove animations" never shortens
 * a hold into a tap. Never put a confirm dialog on top of a hold.
 */
@Composable
fun HoldToConfirm(
    verb: HoldVerb,
    objectName: String,
    onConfirm: () -> Unit,
    modifier: Modifier = Modifier,
    long: Boolean = verb == HoldVerb.Reject,
    danger: Boolean = false,
    enabled: Boolean = true,
    anyway: Boolean = false,
) {
    val labels = holdLabels(verb, objectName, anyway)
    var phase by remember { mutableStateOf(HoldPhase.Idle) }
    val progress = remember { mutableFloatStateOf(0f) }
    val scope = rememberCoroutineScope()
    val job = remember { arrayOfNulls<Job>(1) }
    val view = LocalView.current
    val confirm by rememberUpdatedState(onConfirm)
    val canHold by rememberUpdatedState(enabled)
    val holdMs by rememberUpdatedState(if (long) OsMotion.holdToConfirmLongMs else OsMotion.holdToConfirmMs)

    fun start() {
        if (!canHold || phase != HoldPhase.Idle) return
        job[0]?.cancel()
        val from = progress.floatValue
        phase = HoldPhase.Holding
        // A sliver of fill in the frame of the press, before the first clock tick.
        progress.floatValue = maxOf(from, 0.002f)
        val duration = holdMs
        job[0] = scope.launch {
            val t0 = withFrameNanos { it } - (from * duration * 1_000_000L).toLong()
            while (true) {
                val now = withFrameNanos { it }
                val k = holdProgress((now - t0) / 1_000_000f, duration)
                progress.floatValue = maxOf(k, 0.002f)
                if (k >= 1f) {
                    phase = HoldPhase.Done
                    val tick = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.LONG_PRESS
                    view.performHapticFeedback(tick)
                    confirm()
                    break
                }
            }
        }
    }

    fun cancel() {
        if (phase != HoldPhase.Holding) return
        job[0]?.cancel()
        phase = HoldPhase.Idle
        val from = progress.floatValue
        // Back to empty from where it is, never from full.
        job[0] = scope.launch {
            val t0 = withFrameNanos { it }
            while (true) {
                val now = withFrameNanos { it }
                val t = ((now - t0) / 1_000_000f / OsMotion.fastMs).coerceIn(0f, 1f)
                progress.floatValue = from * (1f - OsMotion.Ease.out.transform(t))
                if (t >= 1f) break
            }
        }
    }

    LaunchedEffect(enabled) { if (!enabled) cancel() }

    val text = when (phase) {
        HoldPhase.Idle -> labels.idle
        HoldPhase.Holding -> labels.holding
        HoldPhase.Done -> labels.done
    }
    HoldSurface(
        labels = labels,
        phase = phase,
        progress = { progress.floatValue },
        danger = danger,
        enabled = enabled,
        modifier = modifier
            .clearAndSetSemantics {
                contentDescription = labels.accessible
                stateDescription = text
                role = Role.Button
                if (!enabled || phase == HoldPhase.Done) disabled()
            }
            .onKeyEvent { e ->
                if (e.key !in HOLD_KEYS) return@onKeyEvent false
                when (e.type) {
                    KeyEventType.KeyDown -> if (e.nativeKeyEvent.repeatCount == 0) start()
                    KeyEventType.KeyUp -> cancel()
                }
                true
            }
            .onFocusChanged { if (!it.isFocused) cancel() }
            .focusable(enabled = enabled && phase != HoldPhase.Done)
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    if (!canHold || phase != HoldPhase.Idle) return@awaitEachGesture
                    down.consume()
                    start()
                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val change = event.changes.firstOrNull { it.id == down.id }
                            if (change == null || !change.pressed || change.isOutOfBounds(size, extendedTouchPadding)) break
                            // Holding keeps the finger here: a parent scroll does not take it.
                            change.consume()
                        }
                    } finally {
                        cancel()
                    }
                }
            },
    )
}

/**
 * The acknowledgement gate: a checkbox row in the stop colour, "I read the warning above", above
 * the hold. Until it is checked the hold is disabled and reads "Hold to approve anyway"; after it
 * the hold runs `OsMotion.holdToConfirmLongMs`. Test tags: `<testTag>-ack` and `<testTag>-hold`.
 */
@Composable
fun AckGate(
    verb: HoldVerb,
    objectName: String,
    onConfirm: () -> Unit,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    initiallyChecked: Boolean = false,
    testTag: String? = null,
) {
    var checked by rememberSaveable { mutableStateOf(initiallyChecked) }
    Column(modifier.then(if (testTag != null) Modifier.testTag(testTag) else Modifier), verticalArrangement = Arrangement.spacedBy(OsSpace.step3)) {
        AckRow(
            checked = checked,
            onChange = { checked = it },
            modifier = if (testTag != null) Modifier.testTag("$testTag-ack") else Modifier,
        )
        HoldToConfirm(
            verb = verb,
            objectName = objectName,
            onConfirm = onConfirm,
            long = true,
            danger = danger,
            enabled = checked,
            anyway = true,
            modifier = if (testTag != null) Modifier.testTag("$testTag-hold") else Modifier,
        )
    }
}

/** The checkbox row of the gate: a 24 dp box with a 1.5 dp stop border in a 48 dp row. */
@Composable
fun AckRow(checked: Boolean, onChange: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    val interaction = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(OsRadius.sm)
    val box by animateColorAsState(
        targetValue = if (checked) OsColor.Verdict.stop else OsColor.Surface.raised,
        animationSpec = tween(OsMotion.fastMs, easing = OsMotion.Ease.out),
        label = "ack-box",
    )
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = OsLayout.touchTarget)
            .toggleable(value = checked, interactionSource = interaction, indication = null, role = Role.Checkbox, onValueChange = onChange),
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(OsLayout.icon)
                .clip(shape)
                .background(box)
                .border(OsStroke.emphasis, OsColor.Verdict.stop, shape),
            contentAlignment = Alignment.Center,
        ) {
            if (checked) KitGlyph(Glyph.Check, Modifier.size(OsLayout.iconSmall), tint = OsColor.Text.inverse)
        }
        Text(text = "I read the warning above", style = roleStyle(OsType.body), color = OsColor.Text.primary)
    }
}

enum class NothingReason(internal val text: String) {
    Endpoints("Endpoints disagree. Nothing to sign."),
    ExecuteCheck("Execute check failed. Nothing to sign."),
}

/**
 * Replaces the hold when the reason cannot be acknowledged: an endpoint mismatch or a failed
 * execute check. A neutral block, `OsLayout.controlHeight` tall, with the stop glyph and one line.
 */
@Composable
fun NothingToSign(reason: NothingReason, modifier: Modifier = Modifier) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = OsLayout.controlHeight)
            .clip(RoundedCornerShape(OsRadius.sm))
            .background(OsColor.Surface.sunken)
            .padding(horizontal = OsSpace.step4)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(OsSpace.step2, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KitGlyph(Glyph.X, Modifier.size(OsLayout.iconSmall), tint = OsColor.Verdict.stop)
        Text(text = reason.text, style = roleStyle(OsType.label), color = OsColor.Text.primary, textAlign = TextAlign.Center)
    }
}
