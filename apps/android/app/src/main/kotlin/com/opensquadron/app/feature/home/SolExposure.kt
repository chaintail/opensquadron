package com.opensquadron.app.feature.home

import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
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
    val loss = quantity.multiply(price).multiply(BigDecimal(drop)).movePointLeft(2)
    Panel {
        Text("What if SOL falls?", style = MaterialTheme.typography.titleMedium)
        Note("$amount SOL at ${Fmt.usd(spot.value.value, Rounding.HalfEven)} · ${Fmt.clock(spot.sourceAt ?: spot.observedAt, now)}")
        Row(horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceEvenly,
            modifier = androidx.compose.ui.Modifier.fillMaxWidth()) {
            for (percent in listOf(10, 20, 30)) {
                FilterChip(selected = drop == percent, onClick = { drop = percent }, label = { Text("−$percent%") })
            }
        }
        val value = if (loss < BigDecimal("0.01")) "Less than $0.01" else Fmt.usd(loss.toPlainString(), Rounding.HalfEven)
        Text("$value less in vault value", style = MaterialTheme.typography.titleMedium)
        Note("Native SOL only · Excludes wrapped SOL and hedges")
        CoinGeckoCredit()
    }
}
