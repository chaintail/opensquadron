package com.opensquadron.app.ui.kit

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import opensquadron.ui.tokens.OsColor
import opensquadron.ui.tokens.OsFont
import opensquadron.ui.tokens.OsLayout
import opensquadron.ui.tokens.OsRadius
import opensquadron.ui.tokens.OsSpace
import opensquadron.ui.tokens.OsStroke
import opensquadron.ui.tokens.OsType

enum class ButtonTone { Primary, Secondary, Danger, Pass }

/**
 * A button. The label starts with the verb ("Approve 12,500 USDC"). Visible height
 * `OsLayout.controlHeight`, or `OsLayout.controlHeightSmall` for a small button inside a 48 dp hit
 * area. Press: scale 0.96 from the first frame; disabled buttons sit at 40% and do not scale.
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
    val interaction = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(OsRadius.sm)
    val (fill, ink) = when (tone) {
        ButtonTone.Primary -> OsColor.Text.primary to OsColor.Text.inverse
        ButtonTone.Secondary -> OsColor.Surface.raised to OsColor.Text.primary
        ButtonTone.Danger -> OsColor.Verdict.stop to OsColor.Text.inverse
        ButtonTone.Pass -> OsColor.Verdict.pass to OsColor.Text.inverse
    }
    val base = roleStyle(OsType.label)
    val style = if (small) base.copy(fontSize = OsFont.Size.sm) else base
    Box(
        modifier
            .then(if (wide) Modifier.fillMaxWidth() else Modifier)
            .heightIn(min = OsLayout.touchTarget)
            .widthIn(min = OsLayout.touchTarget)
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier
                .then(if (wide) Modifier.fillMaxWidth() else Modifier)
                .height(if (small) OsLayout.controlHeightSmall else OsLayout.controlHeight)
                .pressScale(interaction, enabled)
                .alpha(if (enabled) 1f else DISABLED_ALPHA)
                .clip(shape)
                .background(fill)
                .then(if (tone == ButtonTone.Secondary) Modifier.border(OsStroke.hairline, OsColor.Line.strong, shape) else Modifier)
                .padding(horizontal = if (small) OsSpace.step3 else OsSpace.step4),
            horizontalArrangement = Arrangement.spacedBy(OsSpace.step2, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (glyph != null) KitGlyph(glyph, Modifier.size(OsLayout.iconSmall), tint = ink)
            Text(text = Fmt.keepUnits(label), style = style, color = ink, maxLines = 1, softWrap = false)
        }
    }
}

/**
 * A round glyph button: 40 dp visible inside a 48 dp hit area. [label] names the action
 * ("Close", "Copy key") and is the accessible name. The press shows a fill step and the scale.
 */
@Composable
fun OsIconButton(
    glyph: Glyph,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = OsColor.Text.secondary,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        modifier
            .size(OsLayout.touchTarget)
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .size(OsLayout.iconButton)
                .pressScale(interaction, enabled)
                .alpha(if (enabled) 1f else DISABLED_ALPHA)
                .clip(CircleShape)
                .background(if (pressed && enabled) OsColor.Surface.sunken else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            KitGlyph(glyph, Modifier.size(OsLayout.icon), tint = tint)
        }
    }
}
