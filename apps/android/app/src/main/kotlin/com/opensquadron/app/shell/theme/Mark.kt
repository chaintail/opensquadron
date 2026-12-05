package com.opensquadron.app.shell.theme

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import com.opensquadron.app.R

/** The brand mark from `packages/ui-tokens/brand/mark.svg`, loaded unaltered from resources. */
@Composable
fun Mark(modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurface) {
    Icon(
        painter = painterResource(R.drawable.ic_brand_mark),
        contentDescription = null,
        tint = color,
        modifier = modifier,
    )
}

/** Product title in the system Material 3 top-bar typography when no squadron header is active. */
@Composable
fun Wordmark(modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurface) {
    Text(
        text = "OpenSquadron",
        style = MaterialTheme.typography.titleLarge,
        color = color,
        maxLines = 1,
        softWrap = false,
        modifier = modifier,
    )
}

/** Stock Material 3 navigation glyphs used by the shell bars. */
object Glyphs {
    val Back: ImageVector = Icons.AutoMirrored.Filled.ArrowBack
    val More: ImageVector = Icons.Filled.MoreVert
}
