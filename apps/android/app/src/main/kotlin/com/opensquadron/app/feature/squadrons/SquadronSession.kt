package com.opensquadron.app.feature.squadrons

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.live.LiveDataConfig
import com.opensquadron.app.data.live.LiveRepositories
import com.opensquadron.app.data.live.validateServerUri
import java.net.URI
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.settings.ProbeResult
import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import opensquadron.chaincore.model.Address

internal val portfolioServer: String? = BuildConfig.SERVER_URL.takeIf { value ->
    runCatching {
        val uri = URI(value)
        validateServerUri(uri)
        uri.scheme == "https" && uri.rawQuery == null
    }.getOrDefault(false)
}

internal fun readableLabel(value: String, limit: Int) =
    value.filterNot { it.isISOControl() || it.category == CharCategory.FORMAT }.trim().take(limit)

data class SavedSquadron(val address: Address, val name: String?, val archived: Boolean) {
    val title: String get() = name ?: Fmt.shortKey(address.value)
}

/** A view of the current phone settings. A saved address is a bookmark, never signing evidence. */
class SquadronSession internal constructor(
    val saved: List<SavedSquadron>,
    val active: Address?,
    val member: Address?,
    val endpoints: EndpointPair,
    private val config: LiveDataConfig,
    internal val directory: SquadronDirectory,
) {
    val repositories: DataRepositories by lazy { LiveRepositories(config).repositories }
    val current: SavedSquadron? get() = saved.find { it.address == active }
}

/** The shell, wallet and tab screens observe the same private preferences, including on Back. */
@Composable
fun rememberSquadronSession(): SquadronSession {
    val app = LocalContext.current.applicationContext
    val directory = remember(app) { SquadronDirectory(app) }
    var revision by remember(directory) { mutableStateOf(0) }
    DisposableEffect(directory) {
        val observer = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> revision++ }
        directory.preferences.registerOnSharedPreferenceChangeListener(observer)
        onDispose { directory.preferences.unregisterOnSharedPreferenceChangeListener(observer) }
    }
    return remember(directory, revision) { directory.session() }
}

internal class SquadronDirectory(private val context: Context) {
    val preferences: SharedPreferences = context.getSharedPreferences("squadron-directory", Context.MODE_PRIVATE)

    fun endpoints(): EndpointPair = EndpointPair(
        preferences.getString("primary", null) ?: EndpointPair.Default.primary,
        preferences.getString("secondary", null) ?: EndpointPair.Default.secondary,
    ).takeIf { it.problem() == null } ?: EndpointPair.Default

    fun session(): SquadronSession {
        val saved = entries()
        val active = saved.find { !it.archived && it.address.value == preferences.getString("active", null) }
        val endpoints = endpoints()
        val member = PreferencesAuthorizationStore(context).load()?.account?.address?.let(AppLinks::parseAddress)
        val config = LiveDataConfig(
            primaryRpcEndpoint = endpoints.primary,
            verificationRpcEndpoint = endpoints.secondary,
            serverBaseUrl = portfolioServer,
            squadrons = saved.filterNot { it.archived }.map { it.address },
            squadronNames = saved.mapNotNull { entry -> entry.name?.let { entry.address to it } }.toMap(),
        )
        return SquadronSession(saved, active?.address, member, endpoints, config, this)
    }

    private fun entries() = preferences.getStringSet("saved", emptySet()).orEmpty()
        .mapNotNull(AppLinks::parseAddress)
        .map { address ->
            SavedSquadron(address, preferences.getString("name/${address.value}", null),
                preferences.getBoolean("archive/${address.value}", false))
        }.sortedBy { it.title.lowercase() }

    fun walletChanged() {
        preferences.edit().putLong("walletRevision", preferences.getLong("walletRevision", 0) + 1).apply()
    }

    fun saveEndpoints(probe: ProbeResult) {
        require(probe.passed && probe.tested.problem() == null)
        preferences.edit().putString("primary", probe.tested.primary)
            .putString("secondary", probe.tested.secondary).apply()
    }

    fun open(identity: SquadronIdentity, pair: EndpointPair): Boolean {
        if (endpoints() != pair) return false
        val key = identity.address.value
        preferences.edit().putStringSet("saved", preferences.getStringSet("saved", emptySet()).orEmpty() + key)
            .putString("active", key).remove("archive/$key").apply()
        return true
    }

    fun rename(address: Address, name: String) {
        val label = readableLabel(name, 48).takeIf { it.isNotEmpty() }
        preferences.edit().putString("name/${address.value}", label).apply()
    }

    fun archive(address: Address, archive: Boolean) {
        val change = preferences.edit().putBoolean("archive/${address.value}", archive)
        if (archive && preferences.getString("active", null) == address.value) change.remove("active")
        change.apply()
    }
}
