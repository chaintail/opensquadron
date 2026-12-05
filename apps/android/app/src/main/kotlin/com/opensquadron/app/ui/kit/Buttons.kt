package com.opensquadron.app.ui.kit

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.shell.theme.OsTheme

enum class ButtonTone { Primary, Secondary, Danger, Pass }

/**
 * Stock Material 3 button (`Button` for filled tones, `OutlinedButton` for secondary). Keeps
 * Material 3 default pill shape, ripple, disabled treatment and 48 dp minimum touch target.
 * A signature never goes through this button: use [HoldToConfirm].
 */
@Composable
fun OsButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tone: ButtonTone = ButtonTone.Secondary,
    small: Boolean = false,
    wide: Boolean = false,
    glyph: Glyph? = null,
    enabled: Boolean = true,
) {
    val buttonModifier = if (wide) modifier.fillMaxWidth() else modifier
    val padding = if (small) {
        PaddingValues(horizontal = OsSpacing.lg, vertical = OsSpacing.sm)
    } else {
        ButtonDefaults.ContentPadding
    }
    val content: @Composable RowScope.() -> Unit = {
        if (glyph != null) {
            KitGlyph(glyph, Modifier.size(ButtonDefaults.IconSize))
            Spacer(Modifier.size(ButtonDefaults.IconSpacing))
        }
        Text(
            text = Fmt.keepUnits(label),
            maxLines = 1,
            softWrap = false,
        )
    }
    when (tone) {
        ButtonTone.Primary -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            contentPadding = padding,
            content = content,
        )
        ButtonTone.Secondary -> OutlinedButton(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            contentPadding = padding,
            content = content,
        )
        ButtonTone.Danger -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
                contentColor = MaterialTheme.colorScheme.onError,
            ),
            contentPadding = padding,
            content = content,
        )
        ButtonTone.Pass -> Button(
            onClick = onClick,
            modifier = buttonModifier,
            enabled = enabled,
            colors = ButtonDefaults.buttonColors(
                containerColor = OsTheme.semantic.positive,
                contentColor = OsTheme.semantic.onPositive,
            ),
            contentPadding = padding,
            content = content,
        )
    }
}

/**
 * Stock Material 3 `IconButton` with a 48 dp touch target and default ripple. [label] names the
 * action ("Close", "Copy") for accessibility.
 */
@Composable
fun OsIconButton(
    glyph: Glyph,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    IconButton(
        onClick = onClick,
        enabled = enabled,
        colors = IconButtonDefaults.iconButtonColors(contentColor = tint),
        modifier = modifier.semantics { contentDescription = label },
    ) {
        KitGlyph(glyph, Modifier.size(OsSpacing.icon))
    }
}
