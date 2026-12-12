package com.opensquadron.app.feature.squadrons

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme
import com.opensquadron.app.ui.kit.Glyph
import com.opensquadron.app.ui.kit.KitGlyph

@Composable
internal fun Page(content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = OsSpacing.dialogMaxWidth).fillMaxWidth()
                .verticalScroll(rememberScrollState()).navigationBarsPadding().padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.lg),
            content = content,
        )
    }
}

@Composable
internal fun Panel(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = MaterialTheme.shapes.extraLarge,
    ) {
        Column(
            Modifier.padding(OsSpacing.lg),
            verticalArrangement = Arrangement.spacedBy(OsSpacing.sm),
            content = content,
        )
    }
}

@Composable
internal fun Heading(text: String) {
    Text(text, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
}

@Composable
internal fun Note(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun Message(text: String, problem: Boolean = true, modifier: Modifier = Modifier) {
    val semantic = OsTheme.semantic
    Surface(
        modifier = modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
        shape = MaterialTheme.shapes.medium,
        color = if (problem) MaterialTheme.colorScheme.errorContainer else semantic.positiveContainer,
        contentColor = if (problem) MaterialTheme.colorScheme.onErrorContainer else semantic.onPositiveContainer,
    ) {
        Text(text, Modifier.padding(OsSpacing.md), style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
internal fun NavRow(label: String, detail: String?, tag: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget).testTag(tag)
            .clickable(role = Role.Button, onClick = onClick).padding(vertical = OsSpacing.xs),
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.titleMedium)
            if (detail != null) Note(detail)
        }
        KitGlyph(Glyph.Right)
    }
}
