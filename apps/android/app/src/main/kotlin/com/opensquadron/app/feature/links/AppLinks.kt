package com.opensquadron.app.feature.links

import android.content.Context
import android.content.Intent
import android.net.Uri
import java.net.URI
import com.opensquadron.app.BuildConfig
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.ShellActivity
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.routeTo

/**
 * Validated destination carried by an `opensquadron://` deep link, an Android App Link
 * (`https://<webHost>/s/...`), a QR code, or a tapped push notification.
 *
 * Links only navigate to a squadron or proposal. Signing still reads and compares the accounts
 * from two independent RPC endpoints on device before any approval or execution can unlock.
 */
sealed interface AppLink {
    val multisig: Address

    /** Relative path matching the `Feature.links` convention (`/s/<multisig>` or `/s/<multisig>/p/<index>`). */
    val path: String

    /** Canonical app-scheme URI (`opensquadron://s/...`). */
    val appUri: String

    /** Only the public address and proposal number belong in a share, regardless of the caller. */
    fun httpsUri(): String {
        require(AppLinks.parseAddress(multisig.value) == multisig)
        val webPath = when (this) {
            is Squadron -> path
            is Proposal -> {
                require(AppLinks.parseIndex(index.value) == index)
                "/s/${multisig.value}/proposals/${index.value}"
            }
        }
        return "https://${BuildConfig.WEB_HOST}$webPath"
    }

    /** Opens squadron overview (S05) for [multisig]. */
    data class Squadron(override val multisig: Address) : AppLink {
        override val path: String get() = "/s/${multisig.value}"
        override val appUri: String get() = "$APP_SCHEME://$APP_HOST/${multisig.value}"
    }

    /** Opens proposal detail (S10) for [multisig] and proposal [index]. */
    data class Proposal(
        override val multisig: Address,
        val index: U64,
    ) : AppLink {
        override val path: String get() = "/s/${multisig.value}/p/${index.value}"
        override val appUri: String get() = "$APP_SCHEME://$APP_HOST/${multisig.value}/p/${index.value}"
    }

    companion object {
        const val APP_SCHEME = "opensquadron"
        const val APP_HOST = "s"
        const val SQUADRON_LINK_PATTERN = "/s/{multisig}"
        const val PROPOSAL_LINK_PATTERN = "/s/{multisig}/p/{index}"
        const val PROPOSAL_WEB_LINK_PATTERN = "/s/{multisig}/proposals/{index}"
    }
}

/**
 * Strict parser and router for OpenSquadron links:
 * - `opensquadron://s/<multisig>` and `opensquadron://s/<multisig>/p/<index>`
 * - `https://<webHost>/s/<multisig>`, `/s/<multisig>/p/<index>`, and `/s/<multisig>/proposals/<index>`
 *
 * The manifest intent filters admit any `opensquadron://s/...` or `https://<webHost>/s/...`
 * prefix, so this parser is the authority: exact path shape, validated 32-byte Base58 address,
 * valid unsigned 64-bit proposal index, no userinfo, no custom port, no percent-encoded path
 * tricks, and bounded URI length.
 */
object AppLinks {
    const val MAX_URI_LENGTH = 256

    private val appSquadronPath = Regex("^/([^/]+)/?$")
    private val appProposalPath = Regex("^/([^/]+)/p/([^/]+)$")
    private val httpsSquadronPath = Regex("^/s/([^/]+)/?$")
    private val httpsProposalPath = Regex("^/s/([^/]+)/(?:p|proposals)/([^/]+)$")
    private val hostPattern = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$")

    /** True when the activity was brought back from Recents with its original launch intent. */
    fun fromHistory(flags: Int): Boolean =
        (flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

    /** Allowed HTTPS link hosts derived from [webHost] (defaulting to `BuildConfig.WEB_HOST`). */
    fun defaultHosts(webHost: String = BuildConfig.WEB_HOST): Set<String> =
        normalizeHost(webHost)?.let(::setOf) ?: emptySet()

    /** Parses a `VIEW` intent unless it was replayed from Recents history. */
    fun parse(
        intent: Intent?,
        allowedHosts: Set<String> = defaultHosts(),
    ): AppLink? {
        if (intent == null || fromHistory(intent.flags)) return null
        return parse(intent.action, intent.dataString, allowedHosts)
    }

    /** Parses a pasted URL or scanned S03 QR payload without requiring an Android `Intent`. */
    fun parseUrl(
        raw: String?,
        allowedHosts: Set<String> = defaultHosts(),
    ): AppLink? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return parse(Intent.ACTION_VIEW, trimmed, allowedHosts)
    }

    /** Proposal QR and paste accept exactly what the share view emits, including its trusted origin. */
    fun sharedProposal(raw: String): AppLink.Proposal? =
        (parse(Intent.ACTION_VIEW, raw) as? AppLink.Proposal)?.takeIf { it.httpsUri() == raw }

    /** Parses an `ACTION_VIEW` URI string against [allowedHosts]. Returns null for any invalid input. */
    fun parse(
        action: String?,
        data: String?,
        allowedHosts: Set<String> = defaultHosts(),
    ): AppLink? {
        if (action != Intent.ACTION_VIEW || data == null || data.isEmpty() || data.length > MAX_URI_LENGTH) {
            return null
        }
        if (data.any { it.code < 0x20 || it.code == 0x7f }) return null
        val uri = try {
            URI(data)
        } catch (_: Exception) {
            return null
        }
        if (uri.rawUserInfo != null || uri.port != -1 || uri.rawQuery != null || uri.rawFragment != null) return null
        val rawPath = uri.rawPath ?: return null
        if ('%' in rawPath) return null

        val scheme = uri.scheme ?: return null
        val host = uri.host ?: return null
        // URI.port alone accepts a dangling colon. Never discard unparsed authority bytes.
        if (uri.rawAuthority != host) return null
        return when {
            scheme == AppLink.APP_SCHEME -> {
                if (host != AppLink.APP_HOST) return null
                parseSegments(rawPath, appSquadronPath, appProposalPath)
            }
            scheme == "https" -> {
                val normalizedAllowed = allowedHosts.mapNotNull(::normalizeHost).toSet()
                if (host !in normalizedAllowed) return null
                parseSegments(rawPath, httpsSquadronPath, httpsProposalPath)
            }
            else -> null
        }
    }

    /** Builds an explicit `ACTION_VIEW` intent to open [link] in [ShellActivity]. */
    fun openIntent(context: Context, link: AppLink): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(link.appUri), context, ShellActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)

    /** Builds a plain-text share intent carrying the canonical HTTPS URL for [link]. */
    fun shareIntent(link: AppLink): Intent =
        Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, link.httpsUri())

    /**
     * Resolves [link] against the registered [features] using each feature's declared [Feature.links]
     * patterns. Returns null when no screen handling that link is registered in this build.
     */
    fun resolveRoute(link: AppLink, features: List<Feature>): String? = when (link) {
        is AppLink.Proposal -> {
            val feature = features.firstOrNull { candidate ->
                candidate.links.any { pattern ->
                    pattern == AppLink.PROPOSAL_LINK_PATTERN || pattern == AppLink.PROPOSAL_WEB_LINK_PATTERN
                }
            }
            feature?.routeTo(
                "multisig" to link.multisig.value,
                "index" to link.index.value,
            )
        }
        is AppLink.Squadron -> {
            val feature = features.firstOrNull { candidate ->
                AppLink.SQUADRON_LINK_PATTERN in candidate.links
            }
            feature?.routeTo("multisig" to link.multisig.value)
        }
    }

    /** Navigates to [link] through [nav] when a matching feature is registered; returns true if opened. */
    fun navigate(link: AppLink, features: List<Feature>, nav: ShellNavigator): Boolean {
        val route = resolveRoute(link, features) ?: return false
        nav.open(route)
        return true
    }

    internal fun parseAddress(raw: String): Address? = runCatching {
        Base58.address(raw)
        Address(raw)
    }.getOrNull()

    internal fun parseIndex(raw: String): U64? = runCatching {
        require(raw.length in 1..20 && raw[0] in '1'..'9' && raw.all { it in '0'..'9' })
        require(raw.toULongOrNull() != null)
        U64(raw)
    }.getOrNull()

    internal fun normalizeHost(raw: String): String? {
        val trimmed = raw.trim().lowercase()
            .removePrefix("https://")
            .removePrefix("http://")
            .substringBefore('/')
        if (trimmed.isEmpty() || trimmed.length > 253) return null
        return trimmed.takeIf { hostPattern.matches(it) }
    }

    private fun parseSegments(
        rawPath: String,
        squadronPattern: Regex,
        proposalPattern: Regex,
    ): AppLink? {
        proposalPattern.matchEntire(rawPath)?.let { match ->
            val multisig = parseAddress(match.groupValues[1]) ?: return null
            val index = parseIndex(match.groupValues[2]) ?: return null
            return AppLink.Proposal(multisig, index)
        }
        squadronPattern.matchEntire(rawPath)?.let { match ->
            val multisig = parseAddress(match.groupValues[1]) ?: return null
            return AppLink.Squadron(multisig)
        }
        return null
    }
}
