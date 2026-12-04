package com.opensquadron.app.wallet

/**
 * The port to a wallet. The Mobile Wallet Adapter 2.0.8 client implements it for the device; the
 * unit tests implement it with a fake wallet. Only [WalletBridge] calls it.
 */
interface WalletTransport {
    /**
     * Opens one association with [target], runs [block] inside it and closes it. Throws a
     * [WalletFailure] when the wallet cannot be reached or answers with an error.
     */
    suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T
}

/**
 * Which wallet an association opens: the package chosen in the picker and the endpoint the wallet
 * named when it last authorized. Both null lets the system choose.
 */
data class WalletTarget(val packageName: String?, val uriBase: String?)

/** The requests the bridge makes inside one association. */
interface WalletChannel {
    /** `authorize` with our identity; [authToken] reauthorizes a stored connection. */
    suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant

    /** `get_capabilities`. */
    suspend fun capabilities(): WalletCapabilities

    /** `signAndSendTransactions` with exactly one payload. Returns the 64-byte transaction signature. */
    suspend fun signAndSend(release: Release): ByteArray

    /** `signTransactions` with exactly one payload. Returns the signed transaction. */
    suspend fun signTransactions(release: Release): ByteArray
}

/**
 * One transaction the bridge has cleared for one wallet request. Only [WalletBridge] creates a
 * release, after its verifier passed the transaction; a transport cannot be asked to sign
 * anything else. Each release carries exactly one transaction.
 */
sealed interface Release {
    /** A copy of the cleared wire bytes. */
    fun transaction(): ByteArray

    val version: TxVersion
}

/** How a wallet request can fail. A transport maps its client's errors onto these. */
sealed class WalletFailure(message: String) : Exception(message) {
    /** The person declined in the wallet. Nothing was signed. */
    class Declined : WalletFailure("declined in the wallet")

    /** The wallet refused the authorization token or the authorization. */
    class NotAuthorized : WalletFailure("the wallet did not authorize this app")

    /** No installed app answers Mobile Wallet Adapter, or the chosen one is gone. */
    class NoWallet : WalletFailure("no wallet answered")

    /** The wallet signed but could not submit (sign-and-send only). */
    class NotSubmitted(detail: String) : WalletFailure(detail)

    /** The wallet rejected the payload as malformed or unsupported. */
    class InvalidPayload(detail: String) : WalletFailure(detail)

    /** The wallet takes fewer transactions per request than were sent. */
    class TooManyPayloads : WalletFailure("the wallet takes fewer transactions per request")

    /** Anything else the wallet or the association reported. */
    class Other(detail: String) : WalletFailure(detail)
}
