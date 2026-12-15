package com.opensquadron.app.ui.kit

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalUriHandler

/** Keep the provider link visible even on devices without an installed browser. */
@Composable
internal fun CoinGeckoCredit() {
    val browser = LocalUriHandler.current
    val url = "https://www.coingecko.com/en/api/"
    var showUrl by remember { mutableStateOf(false) }
    TextButton(onClick = {
        try {
            browser.openUri(url)
        } catch (_: IllegalArgumentException) {
            showUrl = true
        }
    }) {
        Text("Powered by CoinGecko API ↗", style = MaterialTheme.typography.labelMedium)
    }
    if (showUrl) Text(url, style = MaterialTheme.typography.bodySmall)
}
