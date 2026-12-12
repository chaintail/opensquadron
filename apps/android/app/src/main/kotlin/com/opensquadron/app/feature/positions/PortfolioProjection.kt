package com.opensquadron.app.feature.positions

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.portfolioServer
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.Rounding
import java.math.BigDecimal
import java.net.URI
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Exact

internal fun Exact.decimal(): BigDecimal {
    require(value.length <= 128)
    return BigDecimal(value)
}

internal fun BigDecimal.plain(): String = stripTrailingZeros().toPlainString()
internal fun BigDecimal.money(): String {
    if (signum() != 0 && abs() < BigDecimal("0.01")) return plain() + " USD"
    return Fmt.usd(plain(), Rounding.HalfEven)
}

internal fun Exact.money(): String = decimal().money()
internal fun Exact.percent(): String = Fmt.percent(value, 2, Rounding.HalfEven)
internal fun freshProjection(time: Long, now: Long) = time in 1..now && now - time < 60_000L

@Composable
internal fun PortfolioLine(title: String, amount: String, tag: String? = null) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.md)) {
        Note(title, Modifier.weight(1f))
        Text(amount, Modifier.weight(1f).then(if (tag == null) Modifier else Modifier.testTag(tag)),
            style = MaterialTheme.typography.bodyLarge.copy(fontFeatureSettings = "tnum"))
    }
}

/** Only the identity is chain-verified. Server values remain attributed, read-only projections. */
@Composable
internal fun <T : Any> PortfolioProjection(
    nav: ShellNavigator,
    subject: String,
    fetch: suspend (DataRepositories, Address) -> RepositoryResult<T>,
    content: @Composable (value: T, receivedAt: Long, now: Long) -> Unit,
) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val session = rememberSquadronSession()
    val address = session.active
    if (address == null) {
        Page {
            Note("Choose a squadron to see $subject.")
            OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
        }
        return
    }
    var reload by remember(address) { mutableStateOf(0) }
    key(address, session.endpoints, reload) {
        var data by remember { mutableStateOf<T?>(null) }
        var received by remember { mutableStateOf(0L) }
        var now by remember { mutableStateOf(System.currentTimeMillis()) }
        var issue by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(Unit) {
            if (portfolioServer == null) {
                issue = "This build has no portfolio provider. Open the same squadron on the web to see $subject."
                return@LaunchedEffect
            }
            try {
                when (readSquadronIdentity(address, session.endpoints)) {
                    IdentityRead.Mismatch -> issue = STOP
                    IdentityRead.Invalid -> issue = "This address isn’t a valid Squads multisig."
                    IdentityRead.Unavailable -> issue = "Couldn’t verify this squadron with both providers."
                    is IdentityRead.Verified -> when (val result = withContext(Dispatchers.Default) {
                        fetch(session.repositories, address)
                    }) {
                        is RepositoryResult.EndpointMismatch -> issue = STOP
                        is RepositoryResult.NotFound -> issue = "The provider couldn’t find this squadron."
                        is RepositoryResult.Success -> {
                            now = System.currentTimeMillis()
                            received = now
                            data = result.value
                        }
                        else -> issue = "The provider didn’t return a complete report. Refresh to try again."
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                issue = "Couldn’t verify this report. Refresh or check your providers."
            }
            while (data != null) {
                delay(1_000)
                now = System.currentTimeMillis()
            }
        }
        Page {
            val current = data
            val problem = issue
            if (problem != null) {
                Message(problem)
                if (portfolioServer != null) {
                    OsButton("Try again", { reload++ }, wide = true)
                    OsButton("Check providers", { nav.open(SettingsFeature.route) }, wide = true)
                }
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            } else if (current == null) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Note("Checking providers and loading $subject…")
            } else {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(session.current?.title ?: Fmt.shortKey(address.value), Modifier.weight(1f),
                        style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = { reload++ }) { Text("Refresh") }
                }
                Note("${portfolioServer?.let { URI(it).host }} · Received ${Fmt.clock(received, now)}")
                if (!freshProjection(received, now)) {
                    Message("This report is over a minute old or the device clock changed. Refresh before using these values.")
                }
                content(current, received, now)
            }
        }
    }
}
