package com.opensquadron.app.wallet

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.withResumed
import com.solana.mobilewalletadapter.clientlib.AdapterOperations
import com.solana.mobilewalletadapter.clientlib.LocalAdapterOperations
import com.solana.mobilewalletadapter.clientlib.RpcCluster
import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario
import com.solana.mobilewalletadapter.clientlib.scenario.Scenario
import com.solana.mobilewalletadapter.common.ProtocolContract
import com.solana.mobilewalletadapter.common.protocol.SessionProperties
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/**
 * Launches a Mobile Wallet Adapter association intent from the foreground activity and notifies
 * [onResult] with Android's `Activity.RESULT_*` code once the wallet activity returns.
 */
fun interface WalletActivityLauncher {
    suspend fun launch(intent: Intent, onResult: (Int) -> Unit)
}

/**
 * Activity-bound [WalletActivityLauncher]. Registered in `ComponentActivity.onCreate` (before the
 * activity reaches `STARTED`, as AndroidX Activity Result requires) and detached in `onDestroy`.
 */
class ComponentActivityWalletLauncher(
    private val activity: ComponentActivity,
) : WalletActivityLauncher {
    @Volatile
    private var pendingCallback: ((Int) -> Unit)? = null

    private val launcher: ActivityResultLauncher<Intent> =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = pendingCallback
            pendingCallback = null
            callback?.invoke(result.resultCode)
        }

    override suspend fun launch(intent: Intent, onResult: (Int) -> Unit) {
        val caller = currentCoroutineContext()
        activity.withResumed {
            caller.ensureActive()
            check(pendingCallback == null) { "Another wallet association intent is already in flight" }
            pendingCallback = onResult
            try {
                launcher.launch(intent)
            } catch (error: Throwable) {
                pendingCallback = null
                throw error
            }
        }
    }
}

/** Internal seam over [LocalAssociationScenario] so unit tests can exercise the full transport flow. */
internal interface AssociationHandle {
    fun associationIntent(endpointPrefix: Uri?): Intent
    fun start(timeoutMs: Long): AdapterOperations
    val protocolVersion: SessionProperties.ProtocolVersion
    fun close(timeoutMs: Long)
    fun closeAsync()
}

private class LocalAssociationHandle(
    private val scenario: LocalAssociationScenario,
    private val ioDispatcher: CoroutineDispatcher,
) : AssociationHandle {
    override fun associationIntent(endpointPrefix: Uri?): Intent =
        LocalAssociationIntentCreator.createAssociationIntent(endpointPrefix, scenario.port, scenario.session)

    override fun start(timeoutMs: Long): AdapterOperations {
        val client = scenario.start().get(timeoutMs, TimeUnit.MILLISECONDS)
        return LocalAdapterOperations(ioDispatcher, client)
    }

    override val protocolVersion: SessionProperties.ProtocolVersion
        get() = scenario.session.sessionProperties.protocolVersion

    override fun close(timeoutMs: Long) {
        scenario.close().get(timeoutMs, TimeUnit.MILLISECONDS)
    }

    override fun closeAsync() {
        scenario.close()
    }
}

/**
 * Mobile Wallet Adapter 2.0.8 implementation of [WalletTransport].
 *
 * This is the only class in the app that imports `com.solana.mobilewalletadapter.*`. Callers reach
 * a wallet solely through [WalletBridge]; signing methods on the inner channel accept only a
 * [Release] that [WalletBridge.sign] creates after its verifier passes.
 */
class MwaWalletTransport internal constructor(
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clientTimeoutMs: Int = Scenario.DEFAULT_CLIENT_TIMEOUT_MS,
    private val sendIntentTimeoutMs: Long = ASSOCIATION_SEND_INTENT_TIMEOUT_MS,
    private val connectTimeoutMs: Long = ASSOCIATION_CONNECT_DISCONNECT_TIMEOUT_MS,
    private val postReturnCloseDelayMs: Long = POST_RETURN_CLOSE_DELAY_MS,
    private val handleFactory: (Int, CoroutineDispatcher) -> AssociationHandle = { timeout, dispatcher ->
        LocalAssociationHandle(LocalAssociationScenario(timeout), dispatcher)
    },
) : WalletTransport {

    constructor() : this(ioDispatcher = Dispatchers.IO)

    @Volatile
    private var launcher: WalletActivityLauncher? = null
    private val active = AtomicBoolean()

    /** Attaches the foreground activity launcher; call from `onCreate` before `STARTED`. */
    fun attach(launcher: WalletActivityLauncher) {
        this.launcher = launcher
    }

    /** Detaches [launcher] if it is still current; call from `onDestroy`. */
    fun detach(launcher: WalletActivityLauncher) {
        if (this.launcher === launcher) this.launcher = null
    }

    /** True when at least one wallet on this phone answers Mobile Wallet Adapter. */
    fun isWalletAvailable(packageManager: PackageManager): Boolean =
        runCatching { LocalAssociationIntentCreator.isWalletEndpointAvailable(packageManager) }.getOrDefault(false)

    override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
        currentCoroutineContext().ensureActive()
        if (!active.compareAndSet(false, true)) throw WalletFailure.Other("another wallet session is active")
        return try {
            open(target, block)
        } finally {
            active.set(false)
        }
    }

    private suspend fun <T> open(target: WalletTarget, block: suspend WalletChannel.() -> T): T = coroutineScope {
        val sessionScope = this
        val activeLauncher = launcher
            ?: throw WalletFailure.Other("no foreground activity is attached for wallet signing")
        val handle = handleFactory(clientTimeoutMs, ioDispatcher)
        val rejected = AtomicBoolean()
        fun valid() = !rejected.get() && activeLauncher === launcher
        var delayedClose: Job? = null
        try {
            val endpointPrefix = validHttpsEndpointPrefix(target.uriBase)
            val intent = aimIntent(handle.associationIntent(endpointPrefix), target.packageName)
            try {
                withTimeout(sendIntentTimeoutMs) {
                    if (!valid()) throw WalletFailure.Declined()
                    activeLauncher.launch(intent) { resultCode ->
                        if (resultCode != Activity.RESULT_OK) {
                            rejected.set(true)
                            runCatching { handle.closeAsync() }
                        } else {
                            delayedClose = sessionScope.launch(ioDispatcher) {
                                delay(postReturnCloseDelayMs)
                                runCatching { handle.closeAsync() }
                            }
                        }
                    }
                }
            } catch (missing: ActivityNotFoundException) {
                throw WalletFailure.NoWallet()
            } catch (timeout: TimeoutCancellationException) {
                currentCoroutineContext().ensureActive()
                throw WalletFailure.Other("timed out opening the wallet")
            }

            withContext(ioDispatcher) {
                if (!valid()) throw WalletFailure.Declined()
                val operations = try {
                    handle.start(connectTimeoutMs)
                } catch (cancelled: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    throw WalletFailure.Declined()
                } catch (error: Throwable) {
                    throw mapMwaFailure(error)
                }
                currentCoroutineContext().ensureActive()
                if (!valid()) throw WalletFailure.Declined()
                val channel = MwaWalletChannel(operations, handle.protocolVersion, ::valid)
                channel.block()
            }
        } catch (failure: WalletFailure) {
            throw failure
        } catch (cancelled: CancellationException) {
            currentCoroutineContext().ensureActive()
            throw WalletFailure.Declined()
        } catch (error: Throwable) {
            throw mapMwaFailure(error)
        } finally {
            delayedClose?.cancel()
            withContext(NonCancellable + ioDispatcher) {
                runCatching { handle.close(connectTimeoutMs) }
            }
        }
    }

    companion object {
        /** The transport shared by the app process; attached by `ShellActivity`. */
        val Main: MwaWalletTransport by lazy { MwaWalletTransport() }

        const val ASSOCIATION_SEND_INTENT_TIMEOUT_MS = 20_000L
        const val ASSOCIATION_CONNECT_DISCONNECT_TIMEOUT_MS = 10_000L
        const val POST_RETURN_CLOSE_DELAY_MS = 5_000L

        /** Accepts only absolute hierarchical `https://` endpoints, matching MWA's intent creator. */
        internal fun validHttpsEndpointPrefix(uriBase: String?): Uri? {
            val raw = uriBase?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val parsed = runCatching { Uri.parse(raw) }.getOrNull() ?: return null
            return parsed.takeIf {
                it.scheme == "https" && it.isHierarchical && !it.host.isNullOrBlank() &&
                    it.userInfo == null && it.query == null && it.fragment == null
            }
        }

        /** Targets [packageName] directly so Android opens the chosen wallet instead of a chooser. */
        internal fun aimIntent(intent: Intent, packageName: String?): Intent {
            if (packageName != null) {
                if (packageName.isBlank() || (intent.`package` != null && intent.`package` != packageName) ||
                    (intent.component != null && intent.component?.packageName != packageName)
                ) throw WalletFailure.NoWallet()
                intent.setPackage(packageName)
            }
            return intent
        }

        /** Maps MWA clientlib/protocol exceptions onto [WalletFailure]. */
        internal fun mapMwaFailure(error: Throwable): WalletFailure {
            var cause: Throwable? = error
            while (cause != null) {
                when (cause) {
                    is WalletFailure -> return cause
                    is ActivityNotFoundException -> return WalletFailure.NoWallet()
                    is MobileWalletAdapterClient.NotSubmittedException ->
                        return WalletFailure.NotSubmitted(cause.message ?: "the wallet signed but did not submit")
                    is MobileWalletAdapterClient.InvalidPayloadsException ->
                        return WalletFailure.InvalidPayload(cause.message ?: "the wallet rejected the transaction")
                    is JsonRpc20Client.JsonRpc20RemoteException -> return mapRemoteError(cause)
                    is java.util.concurrent.CancellationException -> return WalletFailure.Declined()
                }
                cause = cause.cause?.takeIf { it !== cause }
            }
            val root = if (error is ExecutionException && error.cause != null) error.cause!! else error
            return WalletFailure.Other(root.message ?: root.javaClass.simpleName)
        }

        private fun mapRemoteError(remote: JsonRpc20Client.JsonRpc20RemoteException): WalletFailure =
            when (remote.code) {
                ProtocolContract.ERROR_AUTHORIZATION_FAILED -> WalletFailure.NotAuthorized()
                ProtocolContract.ERROR_INVALID_PAYLOADS ->
                    WalletFailure.InvalidPayload(remote.message ?: "the wallet rejected the transaction")
                ProtocolContract.ERROR_NOT_SIGNED -> WalletFailure.Declined()
                ProtocolContract.ERROR_NOT_SUBMITTED ->
                    WalletFailure.NotSubmitted(remote.message ?: "the wallet signed but did not submit")
                ProtocolContract.ERROR_TOO_MANY_PAYLOADS -> WalletFailure.TooManyPayloads()
                else -> WalletFailure.Other(remote.message ?: "wallet error ${remote.code}")
            }
    }
}

private class MwaWalletChannel(
    private val operations: AdapterOperations,
    private val protocolVersion: SessionProperties.ProtocolVersion,
    private val valid: () -> Boolean,
) : WalletChannel, StatementChannel {

    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant =
        runMapped {
            val identityUri = Uri.parse(identity.uri)
            val iconUri = Uri.parse(identity.iconPath)
            val result = if (protocolVersion == SessionProperties.ProtocolVersion.V1) {
                operations.authorize(
                    identityUri = identityUri,
                    iconUri = iconUri,
                    identityName = identity.name,
                    chain = chain,
                    authToken = authToken,
                    features = null,
                    addresses = null,
                    signInPayload = null,
                )
            } else if (authToken != null) {
                operations.reauthorize(
                    identityUri = identityUri,
                    iconUri = iconUri,
                    identityName = identity.name,
                    authToken = authToken,
                )
            } else {
                @Suppress("DEPRECATION")
                operations.authorize(
                    identityUri = identityUri,
                    iconUri = iconUri,
                    identityName = identity.name,
                    rpcCluster = rpcClusterFor(chain),
                )
            }
            val accounts = result.accounts.map { account ->
                WalletAccount(account.publicKey, account.accountLabel)
            }
            val uriBase = MwaWalletTransport.validHttpsEndpointPrefix(result.walletUriBase?.toString())?.toString()
            WalletGrant(
                authToken = result.authToken,
                accounts = accounts,
                walletUriBase = uriBase,
            )
        }

    override suspend fun capabilities(): WalletCapabilities =
        runMapped {
            val caps = operations.getCapabilities()
            WalletCapabilities.of(
                maxTransactionsPerRequest = caps.maxTransactionsPerSigningRequest,
                supportedVersions = caps.supportedTransactionVersions.toList(),
                features = caps.supportedOptionalFeatures.toList(),
                // MWA 1.0 wallets always implement signTransactions without listing MWA 2.0 feature ids.
                legacySignTransactionsFlag = protocolVersion == SessionProperties.ProtocolVersion.LEGACY,
            )
        }

    override suspend fun prove(proof: WalletStatement, account: WalletAccount): ByteArray =
        runMapped {
            if (!proof.matches(account)) throw WalletFailure.NotAuthorized()
            val reply = operations.signMessagesDetached(
                messages = arrayOf(proof.message.toByteArray()),
                addresses = arrayOf(account.publicKey),
            ).messages.singleOrNull() ?: throw WalletFailure.NotAuthorized()
            if (!reply.message.contentEquals(proof.message.toByteArray()) ||
                reply.addresses.size != 1 || !account.sameKey(reply.addresses[0])
            ) throw WalletFailure.NotAuthorized()
            reply.signatures.singleOrNull()?.copyOf() ?: throw WalletFailure.NotAuthorized()
        }

    override suspend fun signAndSend(release: Release): ByteArray =
        runMapped(maySubmit = true) {
            val result = operations.signAndSendTransactions(arrayOf(release.transaction()))
            if (result.signatures.size != 1) {
                throw WalletFailure.Other("the wallet returned ${result.signatures.size} signatures for 1 transaction")
            }
            result.signatures[0]
        }

    override suspend fun signTransactions(release: Release): ByteArray =
        runMapped {
            @Suppress("DEPRECATION")
            val result = operations.signTransactions(arrayOf(release.transaction()))
            if (result.signedPayloads.size != 1) {
                throw WalletFailure.Other("the wallet returned ${result.signedPayloads.size} signed transactions for 1 request")
            }
            result.signedPayloads[0]
        }

    private suspend inline fun <T> runMapped(maySubmit: Boolean = false, block: suspend () -> T): T =
        try {
            currentCoroutineContext().ensureActive()
            if (!valid()) throw WalletFailure.Declined()
            val result = block()
            currentCoroutineContext().ensureActive()
            if (!valid()) {
                if (maySubmit) throw WalletFailure.Other("wallet closed after a submission request")
                throw WalletFailure.Declined()
            }
            result
        } catch (failure: WalletFailure) {
            throw failure
        } catch (cancelled: CancellationException) {
            currentCoroutineContext().ensureActive()
            if (maySubmit) throw WalletFailure.Other("wallet closed after a submission request")
            throw WalletFailure.Declined()
        } catch (error: Throwable) {
            throw MwaWalletTransport.mapMwaFailure(error)
        }

    @Suppress("DEPRECATION")
    private fun rpcClusterFor(chain: String): RpcCluster = when (chain) {
        SOLANA_MAINNET, "mainnet-beta" -> RpcCluster.MainnetBeta
        "solana:testnet", "testnet" -> RpcCluster.Testnet
        "solana:devnet", "devnet" -> RpcCluster.Devnet
        else -> RpcCluster.MainnetBeta
    }
}
