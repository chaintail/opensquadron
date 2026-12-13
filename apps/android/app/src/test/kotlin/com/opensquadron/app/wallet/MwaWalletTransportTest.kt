package com.opensquadron.app.wallet

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import com.opensquadron.app.BuildConfig
import com.solana.mobilewalletadapter.clientlib.AdapterOperations
import com.solana.mobilewalletadapter.clientlib.RpcCluster
import com.solana.mobilewalletadapter.clientlib.TransactionParams
import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario
import com.solana.mobilewalletadapter.common.ProtocolContract
import com.solana.mobilewalletadapter.common.protocol.SessionProperties
import com.solana.mobilewalletadapter.common.signin.SignInWithSolana
import java.io.IOException
import java.util.concurrent.CancellationException as JavaCancellationException
import java.util.concurrent.ExecutionException
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MwaWalletTransportTest {

    private val signerPair = WalletTestData.keyPair(12)
    private val signer = signerPair.account("Signer 12")

    private class FakeAdapterOperations(
        var onAuthorizeV2: (Uri, Uri, String, String, String?) -> MobileWalletAdapterClient.AuthorizationResult = { _, _, _, _, _ ->
            error("unexpected authorize v2")
        },
        var onAuthorizeLegacy: (Uri, Uri, String, RpcCluster) -> MobileWalletAdapterClient.AuthorizationResult = { _, _, _, _ ->
            error("unexpected authorize legacy")
        },
        var onReauthorize: (Uri, Uri, String, String) -> MobileWalletAdapterClient.AuthorizationResult = { _, _, _, _ ->
            error("unexpected reauthorize")
        },
        var onCapabilities: () -> MobileWalletAdapterClient.GetCapabilitiesResult = {
            capabilitiesResult(
                maxTx = 10,
                versions = arrayOf("legacy", 0),
                features = arrayOf(ProtocolContract.FEATURE_ID_SIGN_AND_SEND_TRANSACTIONS, ProtocolContract.FEATURE_ID_SIGN_TRANSACTIONS),
            )
        },
        var onSignAndSend: (Array<ByteArray>) -> MobileWalletAdapterClient.SignAndSendTransactionsResult = {
            MobileWalletAdapterClient.SignAndSendTransactionsResult(arrayOf(WalletTestData.signature(33)))
        },
        var onSignTransactions: (Array<ByteArray>) -> MobileWalletAdapterClient.SignPayloadsResult = { payloads ->
            MobileWalletAdapterClient.SignPayloadsResult(payloads)
        },
        var onMessage: (Array<ByteArray>, Array<ByteArray>) -> MobileWalletAdapterClient.SignMessagesResult = { _, _ ->
            error("Unexpected message signing")
        },
    ) : AdapterOperations {
        @Deprecated("Deprecated in MWA 2.0")
        override suspend fun authorize(
            identityUri: Uri,
            iconUri: Uri,
            identityName: String,
            rpcCluster: RpcCluster,
        ): MobileWalletAdapterClient.AuthorizationResult =
            onAuthorizeLegacy(identityUri, iconUri, identityName, rpcCluster)

        override suspend fun authorize(
            identityUri: Uri,
            iconUri: Uri,
            identityName: String,
            chain: String,
            authToken: String?,
            features: Array<String>?,
            addresses: Array<ByteArray>?,
            signInPayload: SignInWithSolana.Payload?,
        ): MobileWalletAdapterClient.AuthorizationResult =
            onAuthorizeV2(identityUri, iconUri, identityName, chain, authToken)

        override suspend fun reauthorize(
            identityUri: Uri,
            iconUri: Uri,
            identityName: String,
            authToken: String,
        ): MobileWalletAdapterClient.AuthorizationResult =
            onReauthorize(identityUri, iconUri, identityName, authToken)

        override suspend fun deauthorize(authToken: String) = Unit

        override suspend fun getCapabilities(): MobileWalletAdapterClient.GetCapabilitiesResult = onCapabilities()

        @Deprecated("Deprecated in MWA 2.0")
        override suspend fun signMessages(
            messages: Array<ByteArray>,
            addresses: Array<ByteArray>,
        ): MobileWalletAdapterClient.SignPayloadsResult = error("unused")

        override suspend fun signMessagesDetached(
            messages: Array<ByteArray>,
            addresses: Array<ByteArray>,
        ): MobileWalletAdapterClient.SignMessagesResult = onMessage(messages, addresses)

        override suspend fun signTransactions(
            transactions: Array<ByteArray>,
        ): MobileWalletAdapterClient.SignPayloadsResult = onSignTransactions(transactions)

        override suspend fun signAndSendTransactions(
            transactions: Array<ByteArray>,
            params: TransactionParams,
        ): MobileWalletAdapterClient.SignAndSendTransactionsResult = onSignAndSend(transactions)
    }

    private class FakeHandle(
        override val protocolVersion: SessionProperties.ProtocolVersion = SessionProperties.ProtocolVersion.V1,
        private val operations: AdapterOperations,
        private val onStart: () -> Unit = {},
    ) : AssociationHandle {
        var seenEndpointPrefix: Uri? = null
        var closedCount = 0
        var asyncClosedCount = 0

        override fun associationIntent(endpointPrefix: Uri?): Intent {
            seenEndpointPrefix = endpointPrefix
            val uri = endpointPrefix?.buildUpon()?.appendEncodedPath("v1/associate/local")?.build()
                ?: Uri.parse("solana-wallet:/v1/associate/local?port=12345")
            return Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        }

        override fun start(timeoutMs: Long): AdapterOperations {
            onStart()
            return operations
        }

        override fun close(timeoutMs: Long) {
            closedCount++
        }

        override fun closeAsync() {
            asyncClosedCount++
        }
    }

    @Test
    fun appIdAndIdentityMatchOwnerDecision() {
        assertEquals("com.opensquadron.app", BuildConfig.APPLICATION_ID)
        assertEquals("OpenSquadron", AppIdentity.Ours.name)
        assertTrue(AppIdentity.Ours.uri.startsWith("https://"))
        assertTrue(Uri.parse(AppIdentity.Ours.iconPath).isRelative)
        assertEquals("app-icon-512.png", AppIdentity.Ours.iconPath)
    }

    @Test
    fun endpointValidationAndIntentAiming() {
        assertEquals(
            "https://wallet.example/mwa",
            MwaWalletTransport.validHttpsEndpointPrefix("https://wallet.example/mwa")?.toString(),
        )
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("http://wallet.example/mwa"))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("solana-wallet:/v1/associate/local"))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("   "))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix(null))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("https://user@wallet.example/mwa"))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("https:///path"))
        assertNull(MwaWalletTransport.validHttpsEndpointPrefix("https://wallet.example/mwa#fragment"))
        assertFailsWith<WalletFailure.NoWallet> {
            MwaWalletTransport.aimIntent(Intent().setPackage("another.app"), WalletApp.SEED_VAULT_PACKAGE)
        }

        val scenario = LocalAssociationScenario(5_000)
        try {
            val baseIntent = LocalAssociationIntentCreator.createAssociationIntent(
                null,
                scenario.port,
                scenario.session,
            )
            assertEquals("solana-wallet", baseIntent.data?.scheme)
            val aimed = MwaWalletTransport.aimIntent(baseIntent, "com.solanamobile.seedvault")
            assertEquals("com.solanamobile.seedvault", aimed.`package`)

            val httpsIntent = LocalAssociationIntentCreator.createAssociationIntent(
                Uri.parse("https://wallet.example/mwa"),
                scenario.port,
                scenario.session,
            )
            assertEquals("https", httpsIntent.data?.scheme)
            assertEquals("wallet.example", httpsIntent.data?.host)
        } finally {
            scenario.close()
        }
    }

    @Test fun memberProofSendsOneReviewedMessageToTheConnectedAccountAndHonorsRejection() = runTest {
        val now = 1_796_460_000_001L
        val proof = MemberAlertSignIn.create(signer.address, WalletTestData.keyPair(99).address, MemberAlertSignIn.API, now)
        var requests = 0
        val operations = FakeAdapterOperations(
            onAuthorizeV2 = { uri, _, _, chain, authToken ->
                assertEquals(MemberAlertSignIn.APP, uri.toString())
                assertEquals(SOLANA_MAINNET, chain)
                assertEquals("connected", authToken)
                authResult("renewed", arrayOf(authorizedAccount(signer.publicKey, "Member")), null)
            },
            onMessage = { messages, addresses ->
                requests++
                assertContentEquals(proof.message.toByteArray(), messages.single())
                assertContentEquals(signer.publicKey, addresses.single())
                throw ExecutionException(JsonRpc20Client.JsonRpc20RemoteException(
                    ProtocolContract.ERROR_NOT_SIGNED, "User declined", null))
            },
            onSignAndSend = { error("Unexpected transaction submission") },
            onSignTransactions = { error("Unexpected transaction signature") },
        )
        val transport = MwaWalletTransport(
            ioDispatcher = StandardTestDispatcher(testScheduler),
            handleFactory = { _, _ -> FakeHandle(SessionProperties.ProtocolVersion.V1, operations) },
        )
        transport.attach { _, _ -> }
        val store = MemoryAuthorizationStore(Authorization("com.solanamobile.seedvault", signer,
            "connected", null, WalletCapabilities(1, setOf(TxVersion.V0), true, true)))
        val bridge = WalletBridge(transport, { _, _, _ -> error("Unexpected transaction review") }, store)
        assertFailsWith<WalletFailure.Declined> { bridge.authenticateAlerts(proof, { now }) { true } }
        assertEquals(1, requests)
    }

    @Test
    fun mwaV2FlowConnectsReauthorizesAndSignsThroughWalletBridge() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val seenTokens = mutableListOf<String?>()
        val seenChains = mutableListOf<String>()
        var signedPayloadCount = 0
        val tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.V0)
        val expectedSig = signerPair.signTxMessage(tx)

        val operations = FakeAdapterOperations(
            onAuthorizeV2 = { uri, icon, name, chain, authToken ->
                assertEquals(AppIdentity.Ours.uri, uri.toString())
                assertEquals(AppIdentity.Ours.iconPath, icon.toString())
                assertEquals(AppIdentity.Ours.name, name)
                seenChains += chain
                seenTokens += authToken
                if (authToken == "stale-token") {
                    throw ExecutionException(
                        JsonRpc20Client.JsonRpc20RemoteException(
                            ProtocolContract.ERROR_AUTHORIZATION_FAILED,
                            "token expired",
                            null,
                        ),
                    )
                }
                authResult(
                    authToken = if (authToken == null) "fresh-token" else "kept-token",
                    accounts = arrayOf(authorizedAccount(signer.publicKey, "Seeker Vault")),
                    walletUriBase = Uri.parse("https://seedvault.example/mwa"),
                )
            },
            onSignAndSend = { payloads ->
                signedPayloadCount = payloads.size
                MobileWalletAdapterClient.SignAndSendTransactionsResult(arrayOf(expectedSig))
            },
        )
        val handles = mutableListOf<FakeHandle>()
        var launchedIntent: Intent? = null
        val transport = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> FakeHandle(SessionProperties.ProtocolVersion.V1, operations).also { handles += it } },
        )
        transport.attach { intent, _ -> launchedIntent = intent }

        val store = MemoryAuthorizationStore()
        val bridge = WalletBridge(
            transport = transport,
            verifier = { _, _, _ -> VerifierVerdict.Pass(tx) },
            store = store,
        )

        val connect = assertIs<ConnectOutcome.Connected>(
            bridge.connect(WalletApp("com.solanamobile.seedvault", "Seed Vault Wallet", preinstalled = true)),
        )
        assertEquals("com.solanamobile.seedvault", launchedIntent?.`package`)
        assertEquals("fresh-token", connect.authorization.authToken)
        assertEquals("https://seedvault.example/mwa", connect.authorization.walletUriBase)
        assertTrue(connect.authorization.capabilities.signTransactions)
        assertEquals(setOf(TxVersion.Legacy, TxVersion.V0), connect.authorization.capabilities.versions)

        // Simulate stale token on signing: MWA channel maps ERROR_AUTHORIZATION_FAILED -> NotAuthorized,
        // and WalletBridge retries authorize(null) in the same association before signing.
        store.save(connect.authorization.copy(authToken = "stale-token"))
        val sent = assertIs<SignOutcome.Sent>(
            bridge.sign(
                WalletTestData.preparedTx(tx, signer),
                WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject),
                SignRoute.SignAndSend,
            ),
        )
        assertEquals(Base58.encode(expectedSig), sent.signature)
        assertEquals(1, signedPayloadCount)
        assertEquals(listOf(null, "stale-token", null), seenTokens)
        assertEquals(listOf(SOLANA_MAINNET, SOLANA_MAINNET, SOLANA_MAINNET), seenChains)
        assertEquals("https://seedvault.example/mwa", handles.last().seenEndpointPrefix?.toString())
        assertTrue(handles.all { it.closedCount == 1 })
    }

    @Test
    fun mwaLegacyFlowUsesReauthorizeAndSignOnlyCapability() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var legacyAuthorizeCalls = 0
        var legacyReauthorizeCalls = 0
        val tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.Legacy)
        val ourSig = signerPair.signTxMessage(tx)
        val signedTx = signerPair.signTransaction(tx, slot = 0)

        val operations = FakeAdapterOperations(
            onAuthorizeLegacy = { _, _, _, cluster ->
                legacyAuthorizeCalls++
                assertEquals(RpcCluster.MainnetBeta, cluster)
                authResult("legacy-1", arrayOf(authorizedAccount(signer.publicKey, null)), null)
            },
            onReauthorize = { _, _, _, token ->
                legacyReauthorizeCalls++
                assertEquals("legacy-1", token)
                authResult("legacy-2", arrayOf(authorizedAccount(signer.publicKey, null)), null)
            },
            onCapabilities = {
                // Legacy MWA 1.0 wallets omit MWA 2.0 feature strings.
                capabilitiesResult(maxTx = 5, versions = arrayOf("legacy"), features = emptyArray())
            },
            onSignTransactions = { payloads ->
                assertEquals(1, payloads.size)
                assertContentEquals(tx, payloads.single())
                MobileWalletAdapterClient.SignPayloadsResult(arrayOf(signedTx))
            },
        )
        val transport = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> FakeHandle(SessionProperties.ProtocolVersion.LEGACY, operations) },
        )
        transport.attach { _, _ -> }

        val bridge = WalletBridge(
            transport = transport,
            verifier = { _, _, _ -> VerifierVerdict.Pass(tx) },
            store = MemoryAuthorizationStore(),
        )
        val connected = assertIs<ConnectOutcome.Connected>(bridge.connect(null))
        assertTrue(connected.authorization.capabilities.signTransactions)
        assertEquals(1, legacyAuthorizeCalls)

        val signed = assertIs<SignOutcome.Signed>(
            bridge.sign(WalletTestData.preparedTx(tx, signer), WalletTestData.signIntent(), SignRoute.SignOnly),
        )
        assertEquals(1, legacyReauthorizeCalls)
        assertEquals(Base58.encode(ourSig), signed.signature)
        assertContentEquals(signedTx, signed.transaction())
    }

    @Test
    fun mwaRejectsMissingOrExtraSignaturesAndPayloads() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.Legacy)
        val validSig = signerPair.signTxMessage(tx)
        val signedTx = signerPair.signTransaction(tx, slot = 0)
        val store = MemoryAuthorizationStore(
            Authorization(
                walletPackage = null,
                account = signer,
                authToken = "tok",
                walletUriBase = null,
                capabilities = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true),
            ),
        )

        val extraSigOps = FakeAdapterOperations(
            onAuthorizeV2 = { _, _, _, _, _ -> authResult("tok", arrayOf(authorizedAccount(signer.publicKey, null)), null) },
            onSignAndSend = { MobileWalletAdapterClient.SignAndSendTransactionsResult(arrayOf(validSig, validSig)) },
            onSignTransactions = { MobileWalletAdapterClient.SignPayloadsResult(arrayOf(signedTx, signedTx)) },
        )
        val transport = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> FakeHandle(SessionProperties.ProtocolVersion.V1, extraSigOps) },
        )
        transport.attach { _, _ -> }
        val bridge = WalletBridge(transport, { _, _, _ -> VerifierVerdict.Pass(tx) }, store)

        assertIs<SignOutcome.Unsettled>(bridge.sign(WalletTestData.preparedTx(tx, signer), WalletTestData.signIntent(), SignRoute.SignAndSend))
        assertIs<SignOutcome.Unsettled>(bridge.sign(WalletTestData.preparedTx(tx, signer), WalletTestData.signIntent(), SignRoute.SignOnly))
    }

    @Test
    fun missingLauncherNoWalletAndCancelAreMappedWithoutCancellingCaller() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val unattached = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> error("must not build handle without launcher") },
        )
        assertFailsWith<WalletFailure.Other> {
            unattached.associate(WalletTarget(null, null)) { error("unused") }
        }

        val noWalletHandle = FakeHandle(operations = FakeAdapterOperations())
        val noWalletTransport = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> noWalletHandle },
        )
        noWalletTransport.attach { _, _ -> throw ActivityNotFoundException("no solana wallet") }
        assertFailsWith<WalletFailure.NoWallet> {
            noWalletTransport.associate(WalletTarget(null, null)) { error("unused") }
        }
        assertEquals(1, noWalletHandle.closedCount)

        // RESULT_CANCELED closes the scenario, causing start() to throw Java CancellationException,
        // which maps to WalletFailure.Declined while keeping the caller coroutine active.
        val cancelHandle = FakeHandle(
            operations = FakeAdapterOperations(),
            onStart = { throw JavaCancellationException("closed on RESULT_CANCELED") },
        )
        val cancelTransport = MwaWalletTransport(
            ioDispatcher = dispatcher,
            handleFactory = { _, _ -> cancelHandle },
        )
        cancelTransport.attach { _, onResult -> onResult(Activity.RESULT_CANCELED) }
        assertFailsWith<WalletFailure.Declined> {
            cancelTransport.associate(WalletTarget(null, null)) { error("unused") }
        }
        assertEquals(1, cancelHandle.asyncClosedCount)
        assertEquals(1, cancelHandle.closedCount)
    }

    @Test
    fun protocolErrorCodesMapToWalletFailures() {
        fun remote(code: Int) = ExecutionException(JsonRpc20Client.JsonRpc20RemoteException(code, "err $code", null))

        assertIs<WalletFailure.NotAuthorized>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_AUTHORIZATION_FAILED)))
        assertIs<WalletFailure.InvalidPayload>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_INVALID_PAYLOADS)))
        assertIs<WalletFailure.Declined>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_NOT_SIGNED)))
        assertIs<WalletFailure.NotSubmitted>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_NOT_SUBMITTED)))
        assertIs<WalletFailure.TooManyPayloads>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_TOO_MANY_PAYLOADS)))
        assertIs<WalletFailure.Other>(MwaWalletTransport.mapMwaFailure(remote(ProtocolContract.ERROR_CLUSTER_NOT_SUPPORTED)))
        assertIs<WalletFailure.NoWallet>(MwaWalletTransport.mapMwaFailure(ActivityNotFoundException()))
        assertIs<WalletFailure.Other>(MwaWalletTransport.mapMwaFailure(ExecutionException(IOException("broken pipe"))))
        assertIs<WalletFailure.InvalidPayload>(MwaWalletTransport.mapMwaFailure(ExecutionException(invalidPayloadsException())))
        assertIs<WalletFailure.NotSubmitted>(MwaWalletTransport.mapMwaFailure(ExecutionException(notSubmittedException())))
    }

    @Test fun aCancelledActivityCannotReturnCredentialsEvenIfTheAdapterCompletes() = runTest {
        var reject: ((Int) -> Unit)? = null
        var capabilities = 0
        val ops = FakeAdapterOperations(
            onAuthorizeV2 = { _, _, _, _, _ ->
                requireNotNull(reject)(Activity.RESULT_CANCELED)
                authResult("late", arrayOf(authorizedAccount(signer.publicKey, "Member")), null)
            },
            onCapabilities = { capabilities++; error("Cancelled request") },
        )
        val handle = FakeHandle(operations = ops)
        val transport = MwaWalletTransport(
            ioDispatcher = StandardTestDispatcher(testScheduler), handleFactory = { _, _ -> handle },
        )
        transport.attach { intent, callback ->
            assertEquals(WalletApp.SEED_VAULT_PACKAGE, intent.`package`)
            reject = callback
        }
        val store = MemoryAuthorizationStore()
        val bridge = WalletBridge(transport, { _, _, _ -> error("No transaction") }, store)
        val wallet = WalletApp(WalletApp.SEED_VAULT_PACKAGE, WalletApp.SEED_VAULT_WALLET, true)
        assertIs<ConnectOutcome.Declined>(bridge.connect(wallet))
        assertNull(store.load())
        assertEquals(0, capabilities)
        assertEquals(1, handle.asyncClosedCount)
        assertEquals(1, handle.closedCount)
    }

    companion object {
        private fun authorizedAccount(
            publicKey: ByteArray,
            label: String?,
        ): MobileWalletAdapterClient.AuthorizationResult.AuthorizedAccount {
            val ctor = MobileWalletAdapterClient.AuthorizationResult.AuthorizedAccount::class.java
                .getDeclaredConstructor(
                    ByteArray::class.java,
                    String::class.java,
                    Array<String>::class.java,
                    Array<String>::class.java,
                )
            ctor.isAccessible = true
            return ctor.newInstance(publicKey, label, null, null)
        }

        private fun authResult(
            authToken: String,
            accounts: Array<MobileWalletAdapterClient.AuthorizationResult.AuthorizedAccount>,
            walletUriBase: Uri?,
        ): MobileWalletAdapterClient.AuthorizationResult {
            val ctor = MobileWalletAdapterClient.AuthorizationResult::class.java
                .getDeclaredConstructor(
                    String::class.java,
                    Array<MobileWalletAdapterClient.AuthorizationResult.AuthorizedAccount>::class.java,
                    Uri::class.java,
                    Uri::class.java,
                    MobileWalletAdapterClient.AuthorizationResult.SignInResult::class.java,
                )
            ctor.isAccessible = true
            return ctor.newInstance(authToken, accounts, walletUriBase, null, null)
        }

        private fun capabilitiesResult(
            maxTx: Int,
            versions: Array<Any>,
            features: Array<String>,
        ): MobileWalletAdapterClient.GetCapabilitiesResult {
            val ctor = MobileWalletAdapterClient.GetCapabilitiesResult::class.java
                .getDeclaredConstructor(
                    Int::class.javaPrimitiveType,
                    Int::class.javaPrimitiveType,
                    Array<Any>::class.java,
                    Array<String>::class.java,
                )
            ctor.isAccessible = true
            return ctor.newInstance(maxTx, 10, versions, features)
        }

        private fun invalidPayloadsException(): MobileWalletAdapterClient.InvalidPayloadsException {
            val ctor = MobileWalletAdapterClient.InvalidPayloadsException::class.java
                .getDeclaredConstructor(String::class.java, String::class.java, Int::class.javaPrimitiveType)
            ctor.isAccessible = true
            return ctor.newInstance("invalid", """{"valid":[false]}""", 1)
        }

        private fun notSubmittedException(): MobileWalletAdapterClient.NotSubmittedException {
            val ctor = MobileWalletAdapterClient.NotSubmittedException::class.java
                .getDeclaredConstructor(String::class.java, String::class.java, Int::class.javaPrimitiveType)
            ctor.isAccessible = true
            return ctor.newInstance("not submitted", """{"signatures":[null]}""", 1)
        }
    }
}
