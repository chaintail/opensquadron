package com.opensquadron.app.ui.kit

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.opensquadron.app.shell.theme.OsSpacing

/**
 * The sheet body layout: optional drag handle, header with [title], monospace [meta] and close
 * action, optional [heading], then scrollable [content]. With [inline] true, renders in place as
 * a bordered Material 3 sheet surface for still renders.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SheetSurface(
    modifier: Modifier = Modifier,
    title: String? = null,
    meta: String? = null,
    heading: String? = null,
    onClose: (() -> Unit)? = null,
    inline: Boolean = false,
    shape: Shape = MaterialTheme.shapes.extraLarge,
    grab: Modifier? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = modifier,
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = if (inline) 0.dp else 1.dp,
        border = if (inline) BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant) else null,
    ) {
        Column(Modifier.fillMaxWidth()) {
            if (grab != null) {
                Box(Modifier.fillMaxWidth().then(grab), contentAlignment = Alignment.Center) {
                    BottomSheetDefaults.DragHandle()
                }
            }
            SheetBody(
                title = title,
                meta = meta,
                heading = heading,
                onClose = onClose,
                scrollable = !inline,
                content = content,
            )
        }
    }
}

@Composable
private fun SheetBody(
    title: String?,
    meta: String?,
    heading: String?,
    onClose: (() -> Unit)?,
    scrollable: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(
                start = OsSpacing.lg,
                end = OsSpacing.lg,
                top = OsSpacing.sm,
                bottom = OsSpacing.xl,
            ),
    ) {
        if (title != null || meta != null || onClose != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = OsSpacing.touchTarget),
                horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (title != null) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
                if (meta != null) {
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelMedium.mono(),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
                Spacer(Modifier.weight(1f))
                if (onClose != null) {
                    OsIconButton(
                        glyph = Glyph.Close,
                        label = "Close",
                        onClick = onClose,
                    )
                }
            }
        }
        if (heading != null) {
            Text(
                text = Fmt.keepUnits(heading),
                modifier = Modifier.padding(top = OsSpacing.xs),
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 2,
            )
        }
        val bodyModifier = if (scrollable) {
            Modifier
                .padding(top = OsSpacing.md)
                .weight(1f, fill = false)
                .verticalScroll(rememberScrollState())
        } else {
            Modifier.padding(top = OsSpacing.md)
        }
        Column(bodyModifier, content = content)
    }
}

/**
 * Stock Material 3 [ModalBottomSheet]. Uses default sheet shape, scrim, drag handle and motion.
 * While [dismissible] is false (a wallet or send in flight), back, scrim tap and swipe down do
 * nothing and the close button and drag handle are hidden.
 */
@OptIn(ExperimentalMaterial3Api::class)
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
    if (!open) return
    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { target ->
            dismissible || target != SheetValue.Hidden
        },
    )
    ModalBottomSheet(
        onDismissRequest = { if (dismissible) onClose() },
        sheetState = sheetState,
        dragHandle = if (dismissible) ({ BottomSheetDefaults.DragHandle() }) else null,
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = dismissible),
        modifier = modifier.semantics { paneTitle = label },
    ) {
        SheetBody(
            title = title,
            meta = meta,
            heading = heading,
            onClose = if (dismissible) onClose else null,
            content = content,
        )
    }
}
