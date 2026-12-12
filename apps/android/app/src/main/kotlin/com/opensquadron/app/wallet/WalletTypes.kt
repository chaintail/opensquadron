package com.opensquadron.app.wallet

import com.opensquadron.app.BuildConfig

/** The chain every authorization asks for (Mobile Wallet Adapter 2.0 chain id). */
const val SOLANA_MAINNET = "solana:mainnet"

/** The largest transaction Solana accepts, in bytes. */
const val MAX_TRANSACTION_BYTES = 1232

/**
 * How the app introduces itself to a wallet. A wallet shows the name and icon on its connect and
 * sign screens and may check the uri against the app's signing certificate.
 *
 * [iconPath] is relative to [uri], as Mobile Wallet Adapter requires.
 */
data class AppIdentity(val name: String, val uri: String, val iconPath: String) {
    companion object {
        /** OpenSquadron, at the web host from docs/decisions/owner.json. */
        val Ours: AppIdentity = AppIdentity(
            name = "OpenSquadron",
            uri = "https://${BuildConfig.WEB_HOST}",
            iconPath = "app-icon-512.png",
        )
    }
}

/** One account a wallet granted: its 32-byte ed25519 public key and the wallet's label for it. */
class WalletAccount(publicKey: ByteArray, val label: String?) {
    private val key: ByteArray = publicKey.copyOf()

    init {
        require(key.size == 32) { "a Solana public key is 32 bytes, got ${key.size}" }
    }

    val publicKey: ByteArray get() = key.copyOf()

    /** The base58 address. */
    val address: String = Base58.encode(key)

    fun sameKey(other: ByteArray): Boolean = key.contentEquals(other)

    override fun equals(other: Any?): Boolean = other is WalletAccount && other.sameKey(key)
    override fun hashCode(): Int = key.contentHashCode()
    override fun toString(): String = "WalletAccount($address)"
}

/** What one `authorize` call returned. */
class WalletGrant(
    val authToken: String,
    val accounts: List<WalletAccount>,
    /** The wallet's own association endpoint, when it names one. */
    val walletUriBase: String?,
)

/** Transaction encodings a wallet accepts. */
enum class TxVersion { Legacy, V0 }

/**
 * What a wallet reports through `get_capabilities`. A field the wallet leaves out is read as the
 * Mobile Wallet Adapter 2.0 default: sign-and-send is mandatory, `signTransactions` is optional.
 */
data class WalletCapabilities(
    /** Null when the wallet sets no limit. */
    val maxTransactionsPerRequest: Int?,
    val versions: Set<TxVersion>,
    val signAndSend: Boolean,
    val signTransactions: Boolean,
    /** Legacy MWA can support sign-only without explicitly advertising the optional feature. */
    val implicitSignOnly: Boolean = false,
) {
    companion object {
        /** Feature ids from the Mobile Wallet Adapter 2.0 specification. */
        const val FEATURE_SIGN_AND_SEND = "solana:signAndSendTransaction"
        const val FEATURE_SIGN_TRANSACTIONS = "solana:signTransactions"

        /** Maps the raw `get_capabilities` fields. */
        fun of(
            maxTransactionsPerRequest: Int?,
            supportedVersions: Collection<Any>,
            features: Collection<String>,
            legacySignTransactionsFlag: Boolean? = null,
        ): WalletCapabilities {
            val versions = supportedVersions.mapNotNull {
                when (it.toString()) {
                    "legacy" -> TxVersion.Legacy
                    "0" -> TxVersion.V0
                    else -> null
                }
            }.toSet()
            return WalletCapabilities(
                maxTransactionsPerRequest = maxTransactionsPerRequest?.takeIf { it > 0 },
                versions = versions,
                signAndSend = true,
                signTransactions = FEATURE_SIGN_TRANSACTIONS in features || legacySignTransactionsFlag == true,
                implicitSignOnly = FEATURE_SIGN_TRANSACTIONS !in features && legacySignTransactionsFlag == true,
            )
        }
    }
}

/**
 * The connection the app keeps between sessions: which wallet, which account, the wallet's
 * authorization token and what the wallet reported in the last session.
 */
data class Authorization(
    /** Package of the wallet chosen in the picker; null when the system chose. */
    val walletPackage: String?,
    val account: WalletAccount,
    val authToken: String,
    val walletUriBase: String?,
    val capabilities: WalletCapabilities,
)

/** The ways a cleared transaction leaves the app. */
enum class SignRoute {
    /** `signAndSendTransactions`: the wallet signs and submits. */
    SignAndSend,

    /**
     * `signTransactions`: the wallet signs and returns the transaction; the app verifies and
     * submits it. Decided from the live wallet session's `capabilities()` answer, never saved
     * settings; refused if the wallet does not report `solana:signTransactions`.
     */
    SignOnly,

    /**
     * Decided inside the live wallet session from `capabilities()`: uses `signTransactions` when
     * reported, otherwise falls back to `signAndSendTransactions` with after-the-fact verification.
     */
    PreferSignOnly,
}

/** Session limits. The whole association, from opening the wallet to its last answer, must fit [sessionMillis]. */
data class WalletTimeouts(val sessionMillis: Long = 180_000L)

/**
 * Told when the app hands the screen to a wallet and when it gets it back, so the app lock does
 * not count a trip to the wallet as leaving the app.
 */
interface WalletTrips {
    fun begin()
    fun end()

    object None : WalletTrips {
        override fun begin() = Unit
        override fun end() = Unit
    }
}
