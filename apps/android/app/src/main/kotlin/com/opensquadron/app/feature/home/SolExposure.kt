package com.opensquadron.app.feature.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.CoinGeckoCredit
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.Rounding
import opensquadron.chaincore.model.ReadingExact
import java.math.BigDecimal

@Composable
internal fun SolExposure(amount: String, spot: ReadingExact, now: Long) {
    val quantity = amount.toBigDecimalOrNull() ?: return
    val price = spot.value.value.toBigDecimalOrNull() ?: return
    if (quantity.signum() <= 0 || price.signum() <= 0) return
    var drop by remember { mutableStateOf(20) }
    val current = quantity.multiply(price)
    val loss = current.multiply(BigDecimal(drop)).movePointLeft(2)
    val colors = MaterialTheme.colorScheme
    val shape = MaterialTheme.shapes.extraLarge
    Panel {
        Text("What if SOL falls?", style = MaterialTheme.typography.titleLarge)
        Note("$amount SOL at ${Fmt.usd(spot.value.value, Rounding.HalfEven)} · ${Fmt.clock(spot.sourceAt ?: spot.observedAt, now)}")
        Row(Modifier.fillMaxWidth().selectableGroup().background(colors.surfaceVariant, shape).padding(OsSpacing.xs)) {
            for (percent in listOf(10, 20, 30)) {
                val active = percent == drop
                Row(
                    Modifier.weight(1f).heightIn(min = OsSpacing.touchTarget).clip(shape)
                        .background(if (active) colors.primary else colors.surfaceVariant)
                        .selectable(active, role = Role.RadioButton, onClick = { drop = percent }),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("−$percent%", color = if (active) colors.onPrimary else colors.onSurfaceVariant,
                        style = MaterialTheme.typography.titleMedium)
                }
            }
        }
        val value = if (loss < BigDecimal("0.01")) "Less than $0.01" else Fmt.usd(loss.toPlainString(), Rounding.HalfEven)
        Text("$value less", style = MaterialTheme.typography.headlineMedium)
        val before = Fmt.usd(current.toPlainString(), Rounding.HalfEven)
        val after = Fmt.usd(current.subtract(loss).toPlainString(), Rounding.HalfEven)
        Text("Native SOL value   $before → $after", style = MaterialTheme.typography.titleMedium)
        Note("Excludes wrapped SOL and hedges")
        CoinGeckoCredit()
    }
}
