package com.opensquadron.app.ui.kit

import android.os.Build
import android.view.HapticFeedbackConstants
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.clipRect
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
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

enum class HoldVerb(internal val word: String) {
    SignIn("sign in"),
    Pause("pause"),
    Approve("approve"),
    Reject("reject"),
    Execute("execute"),
    Cancel("cancel"),
    Propose("propose"),
    Create("create"),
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
    if (verb == HoldVerb.Pause) {
        return HoldLabels(idle, "Keep holding to pause", "Pausing agent", "Hold to pause $objectName".trim())
    }
    return HoldLabels(idle, "Keep holding", "Opening wallet", "Hold to ${verb.word} $objectName".trim())
}

/** Fill fraction 0..1 after [elapsedMs] of a hold lasting [durationMs]. Linear. */
fun holdProgress(elapsedMs: Float, durationMs: Int): Float =
    if (durationMs <= 0) 1f else (elapsedMs / durationMs).coerceIn(0f, 1f)

private val HOLD_KEYS = setOf(Key.Spacebar, Key.Enter, Key.NumPadEnter)

/**
 * Stock Material 3 filled pill button whose container fills from the leading edge as the hold
 * progresses. Unfilled side uses `primaryContainer`/`onPrimaryContainer` (`errorContainer` for
 * danger); progressing fill uses `primary`/`onPrimary` (`error`/`onError` for danger); completion
 * shifts to `OsTheme.semantic.positive`/`onPositive` with a check icon.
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
    val scheme = MaterialTheme.colorScheme
    val semantic = OsTheme.semantic
    val restContainer = when {
        !enabled -> scheme.onSurface.copy(alpha = 0.12f)
        phase == HoldPhase.Done -> semantic.positive
        danger -> scheme.errorContainer
        else -> scheme.primaryContainer
    }
    val restContent = when {
        !enabled -> scheme.onSurface.copy(alpha = 0.38f)
        phase == HoldPhase.Done -> semantic.onPositive
        danger -> scheme.onErrorContainer
        else -> scheme.onPrimaryContainer
    }
    val fillContainer = if (danger) scheme.error else scheme.primary
    val fillContent = if (danger) scheme.onError else scheme.onPrimary

    // Snap colour changes when the colour scheme switches; animate only the Done state transition.
    var lastPrimary by remember { mutableStateOf(scheme.primary) }
    val colorSpec: AnimationSpec<Color> = if (lastPrimary != scheme.primary) {
        snap()
    } else {
        tween(KitMotion.FAST_MS, easing = KitMotion.EaseOut)
    }
    SideEffect { lastPrimary = scheme.primary }
    val baseContainer by animateColorAsState(restContainer, colorSpec, label = "hold-container")

    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val text = when (phase) {
        HoldPhase.Idle -> labels.idle
        HoldPhase.Holding -> labels.holding
        HoldPhase.Done -> labels.done
    }

    Box(
        modifier
            .fillMaxWidth()
            .heightIn(min = OsSpacing.touchTarget)
            .clip(ButtonDefaults.shape)
            .background(baseContainer),
        contentAlignment = Alignment.Center,
    ) {
        // Unfilled layer
        HoldLabelRow(
            text = text,
            showCheck = phase == HoldPhase.Done,
            color = restContent,
        )
        // Filled progress layer clipped cleanly to [0..progress] so text contrast holds on both sides.
        if (enabled && phase != HoldPhase.Done) {
            Box(
                Modifier
                    .matchParentSize()
                    .drawWithContent {
                        val w = size.width * progress().coerceIn(0f, 1f)
                        if (w > 0f) {
                            val left = if (rtl) size.width - w else 0f
                            clipRect(left = left, top = 0f, right = left + w, bottom = size.height) {
                                drawRect(fillContainer)
                                this@drawWithContent.drawContent()
                            }
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                HoldLabelRow(
                    text = text,
                    showCheck = false,
                    color = fillContent,
                )
            }
        }
    }
}

@Composable
private fun HoldLabelRow(text: String, showCheck: Boolean, color: Color) {
    Row(
        modifier = Modifier.padding(horizontal = OsSpacing.xl, vertical = OsSpacing.md),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (showCheck) {
            KitGlyph(Glyph.Check, Modifier.size(ButtonDefaults.IconSize), tint = color)
            Spacer(Modifier.size(ButtonDefaults.IconSpacing))
        }
        Text(
            text = text,
            style = MaterialTheme.typography.labelLarge,
            color = color,
            maxLines = 1,
            softWrap = false,
        )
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
 * [KitMotion.HOLD_MS] ([long]: [KitMotion.HOLD_LONG_MS], the default for reject). Releasing early,
 * sliding off the button or losing focus returns the fill from where it is. Completion gives one
 * haptic tick, turns positive with "Opening wallet" and calls [onConfirm] once. Space or Enter
 * held works the same; accessibility services can invoke the long-click action.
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
    val holdMs by rememberUpdatedState(if (long) KitMotion.HOLD_LONG_MS else KitMotion.HOLD_MS)

    fun complete() {
        job[0]?.cancel()
        progress.floatValue = 1f
        phase = HoldPhase.Done
        val tick = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            HapticFeedbackConstants.CONFIRM
        } else {
            HapticFeedbackConstants.LONG_PRESS
        }
        view.performHapticFeedback(tick)
        confirm()
    }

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
                    complete()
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
                val t = ((now - t0) / 1_000_000f / KitMotion.HOLD_RELEASE_MS).coerceIn(0f, 1f)
                progress.floatValue = from * (1f - KitMotion.EaseOut.transform(t))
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
                if (verb == HoldVerb.Pause) liveRegion = LiveRegionMode.Polite
                role = Role.Button
                if (!enabled || phase == HoldPhase.Done) {
                    disabled()
                } else {
                    onLongClick(label = labels.accessible) {
                        if (canHold && phase == HoldPhase.Idle) {
                            complete()
                            true
                        } else {
                            false
                        }
                    }
                }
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
 * The acknowledgement gate: a checkbox row in the error role, "I read the warning above", above
 * the hold. Until it is checked the hold is disabled and reads "Hold to approve anyway"; after it
 * the hold runs [KitMotion.HOLD_LONG_MS]. Test tags: `<testTag>-ack` and `<testTag>-hold`.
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
    Column(
        modifier.then(if (testTag != null) Modifier.testTag(testTag) else Modifier),
        verticalArrangement = Arrangement.spacedBy(OsSpacing.md),
    ) {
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

/** Stock Material 3 checkbox row in the error role with a 48 dp touch target. */
@Composable
fun AckRow(checked: Boolean, onChange: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = OsSpacing.touchTarget)
            .toggleable(
                value = checked,
                role = Role.Checkbox,
                onValueChange = onChange,
            ),
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.md),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = checked,
            onCheckedChange = null,
            colors = CheckboxDefaults.colors(
                checkedColor = scheme.error,
                uncheckedColor = scheme.error,
                checkmarkColor = scheme.onError,
            ),
        )
        Text(
            text = "I read the warning above",
            style = MaterialTheme.typography.bodyLarge,
            color = scheme.onSurface,
        )
    }
}

enum class NothingReason(internal val text: String) {
    Endpoints("Endpoints disagree. Nothing to sign."),
    ExecuteCheck("Execute check failed. Nothing to sign."),
}

/**
 * Replaces the hold when the reason cannot be acknowledged: an endpoint mismatch or a failed
 * execute check. Drawn with Material 3 `errorContainer` / `onErrorContainer` roles.
 */
@Composable
fun NothingToSign(reason: NothingReason, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = OsSpacing.touchTarget)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        shape = MaterialTheme.shapes.medium,
        color = scheme.errorContainer,
        contentColor = scheme.onErrorContainer,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = OsSpacing.lg, vertical = OsSpacing.md),
            horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            KitGlyph(Glyph.X, Modifier.size(OsSpacing.iconSmall), tint = scheme.onErrorContainer)
            Text(
                text = reason.text,
                style = MaterialTheme.typography.labelLarge,
                color = scheme.onErrorContainer,
                textAlign = TextAlign.Center,
            )
        }
    }
}
