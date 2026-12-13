package com.opensquadron.app.feature.dapps

import java.net.InetAddress
import java.net.URI
import java.util.Locale
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.tx.wire.SquadsPda

internal enum class BrowserIssue(val description: String) {
    Website("Enter an HTTPS address for a public website."),
    Vault("The transaction must use this vault as its only signer and fee payer."),
    Session("The page, vault or account changed. Connect again."),
    Member("Connect a wallet that can create proposals for this squadron."),
    Wire("The site sent a malformed request. No transaction was signed."),
    Unsupported("Request one to four SOL or checked token payments together, or one supported Jupiter swap. Remove other instructions."),
    Mixed("Payments for the same mint disagree about its token program or decimal places."),
    TokenExtension("These token extensions need a separate review. Only plain mints and accounts with no extension beyond ImmutableOwner are supported."),
    TooMany("This request has more than four payments. Ask the site for a smaller request."),
    Associated("Each token payment must use the recipient’s associated account. Include setup once, just before its first payment, only if missing."),
    Swap("This Jupiter route, asset, amount or slippage couldn’t be verified. Start a new swap to choose the details yourself."),
    Lookup("An address table is missing, changing or disagrees across providers. Ask the site for a new request."),
    Signed("Only unsigned transactions can become proposals."),
    Network("Choose Solana Mainnet for this vault."),
    Busy("Finish the current request first."),
    Repeated("This request was already reviewed. Check Proposals before trying again."),
    Denied("Request declined."),
    Expired("The review expired. Start a new visit to try again."),
    Verification("The vault or request couldn’t be verified on both RPCs."),
    Unavailable("The site couldn’t load securely. Check the address and try again."),
    WebView("A newer version of Android System WebView is required for a private visit."),
    Navigation("This site tried to open another origin. Open it separately from Apps."),
    Permission("New windows, downloads and device permissions are blocked."),
}

internal class BrowserRefusal(val issue: BrowserIssue) : IllegalArgumentException(issue.description)
internal fun enforce(condition: Boolean, issue: BrowserIssue = BrowserIssue.Wire) {
    if (!condition) throw BrowserRefusal(issue)
}

/** The address bar never accepts credentials, IP literals, percent-encoded hosts or alternate
 * schemes. The same canonical origin is used by the chrome and the message listener. */
internal class BrowserAddress private constructor(val host: String, val url: String) {
    val origin get() = "https://$host"
    override fun toString() = origin

    companion object {
        private val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
        private val suffix = Regex("[a-z]{2,63}")
        private val reserved = setOf(
            "local", "localhost", "lan", "internal", "home", "invalid", "localdomain",
            "onion", "test", "example", "arpa", "intranet", "corp", "private", "alt",
        )
        fun parse(raw: String?, typed: Boolean = false): BrowserAddress? {
            if (raw == null || raw.length > 2048 || raw.any { it.isISOControl() }) return null
            val text = if (typed) raw.trim() else raw
            if (text.isEmpty() || text.startsWith("/") || text.any {
                    it == '\\' || it.isWhitespace() || it.isISOControl() || it.category == CharCategory.FORMAT
                }
            ) return null
            val full = if (typed && "://" !in text) "https://$text" else text
            if (full.toByteArray().size > 2048) return null
            val uri = runCatching { URI(full) }.getOrNull() ?: return null
            if (!uri.scheme.equals("https", true) || uri.rawUserInfo != null || uri.isOpaque) return null
            val host = uri.host?.lowercase(Locale.ROOT) ?: return null
            if (host.length > 253 || uri.rawAuthority?.lowercase(Locale.ROOT) !in setOf(host, "$host:443")) return null
            val labels = host.split('.')
            if (labels.size < 2 || !suffix.matches(labels.last()) || labels.last() in reserved ||
                labels.any { it.startsWith("xn--") || !label.matches(it) }
            ) return null
            val url = buildString {
                append("https://").append(host).append(uri.rawPath)
                uri.rawQuery?.let { append('?').append(it) }
                uri.rawFragment?.let { append('#').append(it) }
            }
            return BrowserAddress(host, url)
        }
    }
}

/** Runs on the WebView resource interceptor thread. Reject names resolving into a private,
 * loopback, link-local or special-use range even when the URL looks public. */
internal fun publicAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
        address.isSiteLocalAddress || address.isMulticastAddress
    ) return false
    val octets = address.address.map { it.toInt() and 255 }
    if (octets.size == 16) return octets[0] in 0x20..0x3f &&
        octets.take(4) != listOf(0x20, 0x01, 0x0d, 0xb8)
    if (octets.size != 4) return false
    val (a, b, c) = octets
    return a in 1..223 && !(a == 100 && b in 64..127) &&
        !(a == 192 && b == 0 && c in setOf(0, 2)) &&
        !(a == 198 && (b in 18..19 || (b == 51 && c == 100))) &&
        !(a == 203 && b == 0 && c == 113)
}

internal data class BrowserVault(val multisig: Address, val index: Int, val address: Address) {
    init {
        enforce(index in 0..255 && SquadsPda.vault(multisig.value, index).pubkey == address.value, BrowserIssue.Vault)
    }

    fun matches(snapshot: SquadronSnapshot) = snapshot.multisig == multisig &&
        snapshot.vaults.singleOrNull { it.index == index.toLong() }?.address == address

    companion object {
        fun available(snapshot: SquadronSnapshot, selected: Address): List<BrowserVault> {
            enforce(snapshot.multisig == selected && snapshot.vaults.isNotEmpty(), BrowserIssue.Vault)
            enforce(snapshot.vaults.distinctBy { it.index }.size == snapshot.vaults.size, BrowserIssue.Vault)
            return snapshot.vaults.map {
                enforce(it.index in 0L..255L, BrowserIssue.Vault)
                BrowserVault(selected, it.index.toInt(), it.address)
            }
        }
    }
}
