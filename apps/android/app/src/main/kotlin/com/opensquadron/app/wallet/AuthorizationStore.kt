package com.opensquadron.app.wallet

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64

/** Where the bridge keeps the connection between sessions. */
interface AuthorizationStore {
    fun load(): Authorization?
    fun save(authorization: Authorization)
    fun clear()
}

/**
 * Screens have their own bridge and preferences wrapper. Compare and write under the same
 * process lock so a late operation can neither revive a disconnected grant nor erase a new one.
 */
internal fun AuthorizationStore.replace(expected: Authorization?, next: Authorization?): Boolean =
    synchronized(AuthorizationStore::class.java) {
        if (load() != expected) return@synchronized false
        if (next == null) clear() else save(next)
        true
    }

/** Kept in memory only; the connection ends with the process. */
class MemoryAuthorizationStore(initial: Authorization? = null) : AuthorizationStore {
    @Volatile private var kept: Authorization? = initial
    override fun load(): Authorization? = kept
    override fun save(authorization: Authorization) {
        kept = authorization
    }
    override fun clear() {
        kept = null
    }
}

/**
 * Kept in the app's private preferences (the manifest turns backup off, so the token never leaves
 * the phone). The token lets the wallet skip its connect screen; it cannot sign anything by itself.
 */
class PreferencesAuthorizationStore(context: Context) : AuthorizationStore {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    override fun load(): Authorization? {
        val key = prefs.getString(ACCOUNT, null) ?: return null
        val token = prefs.getString(TOKEN, null)?.takeIf(String::isNotBlank) ?: return null
        val publicKey = runCatching { Base64.decode(key, Base64.NO_WRAP) }.getOrNull() ?: return null
        if (publicKey.size != 32) return null
        val versions = prefs.getStringSet(VERSIONS, emptySet()).orEmpty()
            .mapNotNull { name -> TxVersion.entries.firstOrNull { it.name == name } }
            .toSet()
        return Authorization(
            walletPackage = prefs.getString(WALLET, null),
            account = WalletAccount(publicKey, prefs.getString(LABEL, null)),
            authToken = token,
            walletUriBase = prefs.getString(URI_BASE, null),
            capabilities = WalletCapabilities(
                maxTransactionsPerRequest = prefs.getInt(MAX_TX, 0).takeIf { it > 0 },
                versions = versions,
                signAndSend = true,
                signTransactions = prefs.getBoolean(SIGN_ONLY, false),
                implicitSignOnly = prefs.getBoolean(IMPLICIT_SIGN_ONLY, false),
            ),
        )
    }

    override fun save(authorization: Authorization) {
        prefs.edit()
            .putString(WALLET, authorization.walletPackage)
            .putString(ACCOUNT, Base64.encodeToString(authorization.account.publicKey, Base64.NO_WRAP))
            .putString(LABEL, authorization.account.label)
            .putString(TOKEN, authorization.authToken)
            .putString(URI_BASE, authorization.walletUriBase)
            .putInt(MAX_TX, authorization.capabilities.maxTransactionsPerRequest ?: 0)
            .putStringSet(VERSIONS, authorization.capabilities.versions.map { it.name }.toSet())
            .putBoolean(SIGN_ONLY, authorization.capabilities.signTransactions)
            .putBoolean(IMPLICIT_SIGN_ONLY, authorization.capabilities.implicitSignOnly)
            .apply()
    }

    override fun clear() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val FILE = "com.opensquadron.app.wallet"
        const val WALLET = "wallet"
        const val ACCOUNT = "account"
        const val LABEL = "label"
        const val TOKEN = "token"
        const val URI_BASE = "uriBase"
        const val MAX_TX = "maxTransactions"
        const val VERSIONS = "versions"
        const val SIGN_ONLY = "signTransactions"
        const val IMPLICIT_SIGN_ONLY = "implicitSignOnly"
    }
}
