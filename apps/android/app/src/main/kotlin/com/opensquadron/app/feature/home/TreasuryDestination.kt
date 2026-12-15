package com.opensquadron.app.feature.home

import android.content.Context
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.feature.squadrons.SquadronSession
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.portfolioServer
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.net.URI
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.rpc.SolanaRpc

internal fun vaultPreference(multisig: Address) = "$SOLANA_MAINNET/${multisig.value}"

@Composable
internal fun TreasuryDestination(nav: ShellNavigator, assets: Boolean) {
    val lock by AppLock.Main.state.collectAsState()
    if (lock == LockState.Locked) return
    val session = rememberSquadronSession()
    val active = session.active
    if (active == null && !assets) {
        // First launch should open the actual chooser. An existing member goes
        // directly to their treasury on subsequent launches.
        SquadronsFeature.Screen(RouteArgs.None, nav)
        return
    }
    if (active == null) {
        Page {
            Panel {
                Heading(if (assets) "View vault balances" else "View your treasury")
                Note("Choose a squadron to check both providers and see its vaults.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, tone = ButtonTone.Pass, wide = true)
            }
        }
        return
    }
    // Dispose the entire old tree, including work in flight, on any wallet, address or provider change.
    key(SOLANA_MAINNET, active, session.member, session.endpoints, assets) {
        ScopedTreasury(session, active, assets, nav)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScopedTreasury(session: SquadronSession, address: Address, assets: Boolean, nav: ShellNavigator) {
    val app = LocalContext.current.applicationContext
    val prefs = remember { app.getSharedPreferences("vault-selection", Context.MODE_PRIVATE) }
    val preference = vaultPreference(address)
    var selected by remember { mutableStateOf(prefs.getInt(preference, -1).takeIf { it in 0..255 }) }
    var visited by remember {
        mutableStateOf(prefs.getStringSet("$preference/visited", emptySet()).orEmpty().mapNotNull { it.toIntOrNull() }.toSet())
    }
    var generation by remember { mutableStateOf(0) }
    fun refresh() { generation++ }
    key(generation) {
        var read by remember { mutableStateOf<IdentityRead?>(null) }
        LaunchedEffect(Unit) { read = readSquadronIdentity(address, session.endpoints) }
        PullToRefreshBox(isRefreshing = generation > 0 && read == null, onRefresh = ::refresh) {
            when (val result = read) {
                null -> Page {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note("Checking both providers…")
                }
                is IdentityRead.Verified -> {
                    val identity = result.identity
                    val reads = rememberReads(identity, session, assets)
                    val known = knownVaults(reads, selected, visited)
                    val indexes = selected?.let(::listOf) ?: known
                    key(indexes, selected) {
                        var balances by remember { mutableStateOf<BalanceRead?>(null) }
                        var loading by remember { mutableStateOf(true) }
                        var now by remember(reads) { mutableStateOf(System.currentTimeMillis()) }
                        LaunchedEffect(reads) {
                            while (true) {
                                delay(5_000)
                                now = System.currentTimeMillis()
                            }
                        }
                        if (reads.stopped || balances == BalanceRead.Mismatch) {
                            Recovery(STOP, nav, ::refresh)
                        } else {
                            LaunchedEffect(Unit) {
                                // Keep automatic scans bounded. Larger groups can always select an individual vault.
                                if (indexes.size <= MAX_AUTO_VAULTS) {
                                    val reader = VaultReader(session.endpoints)
                                    val native: (BalanceRead.Verified) -> Unit = { balances = it }
                                    balances = if (assets) reader.readAssets(address, indexes, identity.slot, native)
                                    else reader.read(address, indexes, identity.slot, native)
                                }
                                loading = false
                            }
                            TreasuryBody(
                                assets = assets, identity = identity, member = session.member,
                                reads = reads, balances = balances, loading = loading, now = now,
                                server = portfolioServer?.let { URI(it).host },
                                known = known, selected = selected, onSelect = { next ->
                                    if (next != null) visited += next
                                    prefs.edit().putInt(preference, next ?: -1)
                                        .putStringSet("$preference/visited", visited.map { it.toString() }.toSet()).apply()
                                    selected = next
                                },
                                nav = nav, features = ShellRegistry.features, refresh = ::refresh,
                            )
                        }
                    }
                }
                else -> Recovery(when (result) {
                    IdentityRead.Mismatch -> STOP
                    IdentityRead.Invalid -> "The saved address isn’t a valid Squads multisig."
                    else -> "Couldn’t verify this squadron with both providers."
                }, nav, ::refresh)
            }
        }
    }
}

internal const val MAX_AUTO_VAULTS = 8

@Composable
private fun rememberReads(identity: SquadronIdentity, session: SquadronSession, assets: Boolean): TreasuryReads {
    var reads by remember { mutableStateOf(TreasuryReads()) }
    LaunchedEffect(Unit) {
        val repositories = session.repositories
        val address = identity.address
        launch {
            val preview = readProposalPreview(repositories.proposals, identity, session.endpoints)
            val result = preview.result
            reads = reads.copy(proposals = result, queueComplete = preview.complete)
            if (result is RepositoryResult.Success && !assets && session.member?.let { it in identity.executors } == true &&
                result.value.any { it.status == ProposalStatus.V_approved }
            ) {
                val read = try {
                    runInterruptible(Dispatchers.IO) {
                        val pair = session.endpoints
                        SolanaRpc(pair.primary, pair.secondary).readClock(minContextSlot = preview.throughSlot)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                val time = read?.clock?.unixTimestamp?.takeIf { it in 1..Long.MAX_VALUE / 1000L }
                reads = reads.copy(chainTimeMs = time?.times(1000L), clockMismatch = read?.read?.match == false)
            }
        }
        if (portfolioServer != null) {
            if (!assets) launch {
                val sol = opensquadron.chaincore.model.AssetMint("SOL")
                val prices = repositories.market.prices(listOf(sol))
                if (prices is RepositoryResult.Success) reads = reads.copy(solPrice = prices.value[sol])
            }
            launch {
                val overview = validateOverview(repositories.squadrons.overview(address), identity)
                reads = reads.copy(overview = overview)
            }
            if (assets) launch {
                val positions = repositories.positions.list(address)
                reads = reads.copy(positions = positions, positionsAt = System.currentTimeMillis())
            } else launch {
                val health = repositories.risk.health(address)
                reads = reads.copy(health = health, healthAt = System.currentTimeMillis())
            }
        }
    }
    return reads
}

@Composable
private fun Recovery(reason: String, nav: ShellNavigator, refresh: () -> Unit) {
    Page {
        Message(reason)
        OsButton("Try again", refresh, wide = true)
        OsButton("Check endpoints", { nav.open(SettingsFeature.route) }, wide = true)
        OsButton("Change squadron", { nav.open(SquadronsFeature.route) }, wide = true)
    }
}
