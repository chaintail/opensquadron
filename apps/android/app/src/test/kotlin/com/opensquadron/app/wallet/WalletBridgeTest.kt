package com.opensquadron.app.wallet

import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Test

class WalletBridgeTest {

    private val signerPair = WalletTestData.keyPair(1)
    private val otherSignerPair = WalletTestData.keyPair(2)
    private val coSignerPair = WalletTestData.keyPair(3)
    private val signer = signerPair.account("Signer 1")
    private val otherSigner = otherSignerPair.account("Signer 2")
    private val defaultCaps = WalletCapabilities(
        maxTransactionsPerRequest = 10,
        versions = setOf(TxVersion.Legacy, TxVersion.V0),
        signAndSend = true,
        signTransactions = true,
    )

    private class RecordingTrips : WalletTrips {
        var begins = 0
        var ends = 0
        override fun begin() { begins++ }
        override fun end() { ends++ }
    }

    private class FakeTransport(
        private val onAssociate: suspend (WalletTarget, suspend WalletChannel.() -> Any?) -> Any?,
    ) : WalletTransport {
        var associations = 0
        val targets = mutableListOf<WalletTarget>()

        @Suppress("UNCHECKED_CAST")
        override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
            associations++
            targets += target
            return onAssociate(target) { block() } as T
        }
    }

    private inner class FakeChannel(
        var onAuthorize: suspend (AppIdentity, String, String?) -> WalletGrant,
        var onCapabilities: suspend () -> WalletCapabilities,
        var onSignAndSend: suspend (Release) -> ByteArray = { release -> signerPair.signTxMessage(release.transaction()) },
        var onSignTransactions: suspend (Release) -> ByteArray = { error("unexpected signTransactions") },
    ) : WalletChannel {
        val authTokensSeen = mutableListOf<String?>()
        val signAndSendBytes = mutableListOf<ByteArray>()
        val signOnlyBytes = mutableListOf<ByteArray>()

        override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant {
            authTokensSeen += authToken
            return onAuthorize(identity, chain, authToken)
        }

        override suspend fun capabilities(): WalletCapabilities = onCapabilities()

        override suspend fun signAndSend(release: Release): ByteArray {
            val bytes = release.transaction()
            signAndSendBytes += bytes
            return onSignAndSend(release)
        }

        override suspend fun signTransactions(release: Release): ByteArray {
            val bytes = release.transaction()
            signOnlyBytes += bytes
            return onSignTransactions(release)
        }
    }

    private fun connectedStore(
        capabilities: WalletCapabilities = defaultCaps,
        authToken: String = "tok-1",
        walletPackage: String? = "com.solanamobile.wallet",
        uriBase: String? = "https://wallet.example/mwa",
    ): MemoryAuthorizationStore = MemoryAuthorizationStore(
        Authorization(
            walletPackage = walletPackage,
            account = signer,
            authToken = authToken,
            walletUriBase = uriBase,
            capabilities = capabilities,
        ),
    )

    private fun simpleBridge(
        channel: FakeChannel,
        store: AuthorizationStore = connectedStore(),
        verifier: TransactionVerifier = TransactionVerifier { prepared, _, _ ->
            VerifierVerdict.Pass(java.util.Base64.getDecoder().decode(prepared.txB64))
        },
        trips: WalletTrips = WalletTrips.None,
        timeouts: WalletTimeouts = WalletTimeouts(),
    ): Pair<WalletBridge, FakeTransport> {
        val transport = FakeTransport { _, block -> channel.block() }
        val bridge = WalletBridge(
            transport = transport,
            verifier = verifier,
            store = store,
            trips = trips,
            timeouts = timeouts,
        )
        return bridge to transport
    }

    @Test
    fun connectAuthorizesSavesAndReportsTrips() = runTest {
        val store = MemoryAuthorizationStore()
        val trips = RecordingTrips()
        val channel = FakeChannel(
            onAuthorize = { id, chain, token ->
                assertEquals(AppIdentity.Ours, id)
                assertEquals(SOLANA_MAINNET, chain)
                assertNull(token)
                WalletGrant("fresh-token", listOf(signer), "https://seedvault.example/mwa")
            },
            onCapabilities = { defaultCaps },
        )
        val (bridge, transport) = simpleBridge(channel, store = store, trips = trips)
        val app = WalletApp("com.solanamobile.seedvault", "Seed Vault Wallet", preinstalled = true)

        val outcome = bridge.connect(app)
        val connected = assertIs<ConnectOutcome.Connected>(outcome)
        assertEquals("com.solanamobile.seedvault", connected.authorization.walletPackage)
        assertEquals(signer, connected.authorization.account)
        assertEquals("fresh-token", connected.authorization.authToken)
        assertEquals("https://seedvault.example/mwa", connected.authorization.walletUriBase)
        assertEquals(defaultCaps, connected.authorization.capabilities)
        assertEquals(connected.authorization, bridge.authorization)
        assertEquals(1, transport.associations)
        assertEquals(1, trips.begins)
        assertEquals(1, trips.ends)

        bridge.forget()
        assertNull(bridge.authorization)
    }

    @Test
    fun connectRetriesStaleTokenInSameAssociation() = runTest {
        val store = connectedStore(authToken = "expired-tok", walletPackage = "com.wallet.a")
        val channel = FakeChannel(
            onAuthorize = { _, _, token ->
                if (token == "expired-tok") throw WalletFailure.NotAuthorized()
                WalletGrant("new-tok", listOf(signer), null)
            },
            onCapabilities = { defaultCaps },
        )
        val (bridge, transport) = simpleBridge(channel, store = store)

        val connected = assertIs<ConnectOutcome.Connected>(
            bridge.connect(WalletApp("com.wallet.a", "Wallet A", false)),
        )
        assertEquals(listOf("expired-tok", null), channel.authTokensSeen)
        assertEquals(1, transport.associations)
        assertEquals("new-tok", connected.authorization.authToken)
    }

    @Test fun changedOrClearedGrantsStayUntouchedOnLateConnectAndSignResults() = runTest {
        val store = connectedStore()
        val changed = requireNotNull(store.load()).copy(account = otherSigner, authToken = "replacement")
        val late = FakeChannel(
            onAuthorize = { _, _, _ ->
                store.save(changed)
                WalletGrant("late", listOf(signer), null)
            },
            onCapabilities = { defaultCaps },
        )
        val bridge = simpleBridge(late, store).first
        assertIs<ConnectOutcome.Declined>(bridge.connect(null))
        assertEquals(changed, store.load())
        store.save(changed.copy(account = signer, authToken = "original"))
        late.onAuthorize = { _, _, _ ->
            store.save(changed)
            throw WalletFailure.NotAuthorized()
        }
        val tx = WalletTestData.preparedTx(WalletTestData.buildWireTx(signer.publicKey), signer)
        assertIs<SignOutcome.NotAuthorized>(bridge.sign(tx, WalletTestData.signIntent()))
        assertEquals(changed, store.load())
        assertTrue(late.signOnlyBytes.isEmpty() && late.signAndSendBytes.isEmpty())
        late.onAuthorize = { _, _, _ -> store.clear(); WalletGrant("late", listOf(signer), null) }
        assertIs<ConnectOutcome.Declined>(bridge.connect(null))
        assertNull(store.load())
    }

    @Test fun deniedOrStaleConnectDoesNotReplaceTheOldGrant() = runTest {
        val store = connectedStore()
        val before = store.load()
        var selected = true
        val channel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("new", listOf(otherSigner), null) },
            onCapabilities = { selected = false; defaultCaps },
        )
        val bridge = simpleBridge(channel, store).first
        assertIs<ConnectOutcome.Declined>(bridge.connect(null) { selected })
        assertEquals(before, store.load())
        channel.onAuthorize = { _, _, _ -> WalletGrant("", listOf(signer), null) }
        assertIs<ConnectOutcome.Declined>(bridge.connect(null))
        assertEquals(before, store.load())
    }

    @Test
    fun connectMapsDeclinedNoWalletEmptyAccountsAndBusy() = runTest {
        val declinedChannel = FakeChannel(
            onAuthorize = { _, _, _ -> throw WalletFailure.Declined() },
            onCapabilities = { defaultCaps },
        )
        assertEquals(ConnectOutcome.Declined, simpleBridge(declinedChannel, store = MemoryAuthorizationStore()).first.connect(null))

        val noWalletTransport = FakeTransport { _, _ -> throw WalletFailure.NoWallet() }
        val noWalletBridge = WalletBridge(noWalletTransport, { _, _, _ -> error("unused") }, MemoryAuthorizationStore())
        assertEquals(ConnectOutcome.NoWallet, noWalletBridge.connect(null))

        val emptyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok", emptyList(), null) },
            onCapabilities = { defaultCaps },
        )
        assertIs<ConnectOutcome.Failed>(simpleBridge(emptyChannel, store = MemoryAuthorizationStore()).first.connect(null))

        val gate = CompletableDeferred<Unit>()
        val busyChannel = FakeChannel(
            onAuthorize = { _, _, _ ->
                gate.await()
                WalletGrant("tok", listOf(signer), null)
            },
            onCapabilities = { defaultCaps },
        )
        val (busyBridge, _) = simpleBridge(busyChannel, store = MemoryAuthorizationStore())
        val first = async { busyBridge.connect(null) }
        kotlinx.coroutines.yield()
        assertEquals(ConnectOutcome.Busy, busyBridge.connect(null))
        gate.complete(Unit)
        assertIs<ConnectOutcome.Connected>(first.await())
    }

    @Test
    fun signBeforeConnectReturnsNotConnectedWithoutCallingVerifierOrWallet() = runTest {
        var verifierCalls = 0
        val channel = FakeChannel(
            onAuthorize = { _, _, _ -> error("must not open wallet") },
            onCapabilities = { defaultCaps },
        )
        val (bridge, transport) = simpleBridge(
            channel = channel,
            store = MemoryAuthorizationStore(),
            verifier = { _, _, _ ->
                verifierCalls++
                error("must not verify")
            },
        )
        val tx = WalletTestData.buildWireTx(signer.publicKey)
        val outcome = bridge.sign(WalletTestData.preparedTx(tx, signer), WalletTestData.signIntent())
        assertEquals(SignOutcome.NotConnected, outcome)
        assertEquals(0, verifierCalls)
        assertEquals(0, transport.associations)
    }

    @Test
    fun signRefusalOrVerifierErrorNeverOpensWallet() = runTest {
        val trips = RecordingTrips()
        val channel = FakeChannel(
            onAuthorize = { _, _, _ -> error("must not open wallet") },
            onCapabilities = { defaultCaps },
        )
        val tx = WalletTestData.buildWireTx(signer.publicKey)
        val prepared = WalletTestData.preparedTx(tx, signer)
        val intent = WalletTestData.signIntent()

        val (refusingBridge, refusingTransport) = simpleBridge(
            channel = channel,
            verifier = { _, _, _ -> VerifierVerdict.Refuse("wrongMultisig", "multisig mismatch") },
            trips = trips,
        )
        assertEquals(
            SignOutcome.Refused("wrongMultisig", "multisig mismatch"),
            refusingBridge.sign(prepared, intent),
        )
        assertEquals(0, refusingTransport.associations)
        assertEquals(0, trips.begins)

        val (throwingBridge, throwingTransport) = simpleBridge(
            channel = channel,
            verifier = { _, _, _ -> throw IllegalStateException("corrupt input") },
        )
        val refused = assertIs<SignOutcome.Refused>(throwingBridge.sign(prepared, intent))
        assertEquals("malformed", refused.code)
        assertEquals(0, throwingTransport.associations)
    }

    @Test
    fun signRefusesOversizeUnparseableAndWrongFeePayerBeforeOpeningWallet() = runTest {
        val channel = FakeChannel(
            onAuthorize = { _, _, _ -> error("must not open wallet") },
            onCapabilities = { defaultCaps },
        )
        val validTx = WalletTestData.buildWireTx(signer.publicKey)
        val prepared = WalletTestData.preparedTx(validTx, signer)
        val intent = WalletTestData.signIntent()

        val oversizeTx = WalletTestData.buildWireTx(signer.publicKey, extraData = ByteArray(MAX_TRANSACTION_BYTES))
        val (oversizeBridge, t1) = simpleBridge(channel, verifier = { _, _, _ -> VerifierVerdict.Pass(oversizeTx) })
        assertEquals("tooLarge", assertIs<SignOutcome.Refused>(oversizeBridge.sign(prepared, intent)).code)
        assertEquals(0, t1.associations)

        val (badWireBridge, t2) = simpleBridge(channel, verifier = { _, _, _ -> VerifierVerdict.Pass(byteArrayOf(1, 2, 3)) })
        assertEquals("malformed", assertIs<SignOutcome.Refused>(badWireBridge.sign(prepared, intent)).code)
        assertEquals(0, t2.associations)

        val otherPayerTx = WalletTestData.buildWireTx(otherSigner.publicKey)
        val (wrongPayerBridge, t3) = simpleBridge(channel, verifier = { _, _, _ -> VerifierVerdict.Pass(otherPayerTx) })
        assertEquals("wrongFeePayer", assertIs<SignOutcome.Refused>(wrongPayerBridge.sign(prepared, intent)).code)
        assertEquals(0, t3.associations)
    }

    @Test
    fun signAndSendPassesExactClearedBytesAndReturnsBase58Signature() = runTest {
        val cleared = WalletTestData.buildWireTx(signer.publicKey, TxVersion.V0)
        val expectedSig = signerPair.signTxMessage(cleared)
        val trips = RecordingTrips()
        var capturedConnectedKey: String? = null
        val channel = FakeChannel(
            onAuthorize = { _, _, token ->
                assertEquals("tok-1", token)
                WalletGrant("tok-2", listOf(signer), "https://wallet.example/mwa")
            },
            onCapabilities = { defaultCaps },
            onSignAndSend = { release ->
                assertEquals(TxVersion.V0, release.version)
                signerPair.signTxMessage(release.transaction())
            },
        )
        val store = connectedStore(authToken = "tok-1")
        val (bridge, transport) = simpleBridge(
            channel = channel,
            store = store,
            verifier = { _, connectedKey, _ ->
                capturedConnectedKey = connectedKey
                VerifierVerdict.Pass(cleared)
            },
            trips = trips,
        )

        val outcome = bridge.sign(
            WalletTestData.preparedTx(cleared, signer),
            WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject),
            SignRoute.SignAndSend,
        )
        val sent = assertIs<SignOutcome.Sent>(outcome)
        assertEquals(Base58.encode(expectedSig), sent.signature)
        assertEquals(signer.address, capturedConnectedKey)
        assertEquals(1, transport.associations)
        assertEquals(1, channel.signAndSendBytes.size)
        assertContentEquals(cleared, channel.signAndSendBytes.single())
        assertEquals("tok-2", store.load()?.authToken)
        assertEquals(1, trips.begins)
        assertEquals(1, trips.ends)
    }

    @Test
    fun signRejectsUnsupportedVersionAndMissingSignTransactionsCapability() = runTest {
        val v0Tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.V0)
        val legacyOnlyCaps = defaultCaps.copy(versions = setOf(TxVersion.Legacy))
        val channel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { legacyOnlyCaps },
            onSignAndSend = { error("must not sign unsupported version") },
        )
        val (v0Bridge, _) = simpleBridge(channel, store = connectedStore(capabilities = defaultCaps))
        assertIs<SignOutcome.Unsupported>(
            v0Bridge.sign(WalletTestData.preparedTx(v0Tx, signer), WalletTestData.signIntent()),
        )

        // Live session capabilities decide SignOnly (never saved settings): saved signTransactions=false
        // still succeeds when the live wallet session reports signTransactions=true.
        val liveSignOnlyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = true) },
            onSignAndSend = { error("must not fall back to signAndSend") },
            onSignTransactions = { release -> signerPair.signTransaction(release.transaction(), slot = 0) },
        )
        val staleSavedStore = connectedStore(capabilities = defaultCaps.copy(signTransactions = false))
        val (liveCheckBridge, liveCheckTransport) = simpleBridge(liveSignOnlyChannel, store = staleSavedStore)
        assertIs<SignOutcome.Signed>(
            liveCheckBridge.sign(WalletTestData.preparedTx(v0Tx, signer), WalletTestData.signIntent(), SignRoute.SignOnly),
        )
        assertEquals(1, liveCheckTransport.associations)
        assertTrue(staleSavedStore.load()?.capabilities?.signTransactions == true)

        // Live session lacking signTransactions refuses SignOnly before handing anything to the wallet,
        // even if saved settings previously recorded signTransactions=true.
        val droppedCapsChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = false) },
            onSignAndSend = { error("must not fall back to signAndSend") },
            onSignTransactions = { error("must not signTransactions") },
        )
        val savedTrueStore = connectedStore(capabilities = defaultCaps.copy(signTransactions = true))
        val (inSessionBridge, _) = simpleBridge(droppedCapsChannel, store = savedTrueStore)
        val unsupported = assertIs<SignOutcome.Unsupported>(
            inSessionBridge.sign(WalletTestData.preparedTx(v0Tx, signer), WalletTestData.signIntent(), SignRoute.SignOnly),
        )
        assertTrue(unsupported.signOnlyUnavailable)
        assertTrue(droppedCapsChannel.signOnlyBytes.isEmpty())
        assertTrue(droppedCapsChannel.signAndSendBytes.isEmpty())
        assertFalse(savedTrueStore.load()?.capabilities?.signTransactions == true)

        // PreferSignOnly chooses from live capabilities inside the association: uses signTransactions
        // when live reports it (ignoring saved false) and falls back to signAndSend when live omits it.
        val preferOnlyStore = connectedStore(capabilities = defaultCaps.copy(signTransactions = false))
        val preferOnlyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = true) },
            onSignAndSend = { error("must prefer signTransactions when live supports it") },
            onSignTransactions = { release -> signerPair.signTransaction(release.transaction(), slot = 0) },
        )
        val defensiveIntent = WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject)
        assertIs<SignOutcome.Signed>(
            simpleBridge(preferOnlyChannel, store = preferOnlyStore).first
                .sign(WalletTestData.preparedTx(v0Tx, signer), defensiveIntent, SignRoute.PreferSignOnly),
        )

        val preferFallbackStore = connectedStore(capabilities = defaultCaps.copy(signTransactions = true))
        val preferFallbackChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = false) },
            onSignAndSend = { release -> signerPair.signTxMessage(release.transaction()) },
            onSignTransactions = { error("must not call signTransactions when live omits it") },
        )
        assertIs<SignOutcome.Sent>(
            simpleBridge(preferFallbackChannel, store = preferFallbackStore).first
                .sign(WalletTestData.preparedTx(v0Tx, signer), defensiveIntent, SignRoute.PreferSignOnly),
        )
    }

    @Test
    fun signDefaultsToSignOnlyAndClampsApproveExecuteAndApproveAndExecute() = runTest {
        val tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.V0)
        val prepared = WalletTestData.preparedTx(tx, signer)

        // 1. Live wallet supports signTransactions: Approve/Execute/ApproveAndExecute clamp even explicit
        // SignAndSend to SignOnly and never invoke signAndSend.
        val signOnlyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = true) },
            onSignAndSend = { error("must not invoke signAndSend for clamped actions") },
            onSignTransactions = { release -> signerPair.signTransaction(release.transaction(), slot = 0) },
        )
        val (signOnlyBridge, _) = simpleBridge(signOnlyChannel)
        for (action in listOf(
            opensquadron.chaincore.model.SignAction.V_approve,
            opensquadron.chaincore.model.SignAction.V_execute,
            opensquadron.chaincore.model.SignAction.V_approveAndExecute,
        )) {
            val intent = WalletTestData.signIntent(action = action)
            assertIs<SignOutcome.Signed>(signOnlyBridge.sign(prepared, intent))
            assertIs<SignOutcome.Signed>(signOnlyBridge.sign(prepared, intent, SignRoute.SignAndSend))
            assertIs<SignOutcome.Signed>(signOnlyBridge.sign(prepared, intent, SignRoute.PreferSignOnly))
        }
        assertTrue(signOnlyChannel.signAndSendBytes.isEmpty())

        // 2. Live wallet lacks signTransactions: default route (SignOnly) refuses defensive votes too,
        // while explicit SignAndSend/PreferSignOnly remains open for Reject/Cancel only.
        val sendOnlyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps.copy(signTransactions = false) },
            onSignAndSend = { release -> signerPair.signTxMessage(release.transaction()) },
            onSignTransactions = { error("wallet lacks signTransactions") },
        )
        val (sendOnlyBridge, _) = simpleBridge(sendOnlyChannel)
        for (action in listOf(
            opensquadron.chaincore.model.SignAction.V_approve,
            opensquadron.chaincore.model.SignAction.V_execute,
            opensquadron.chaincore.model.SignAction.V_approveAndExecute,
        )) {
            val intent = WalletTestData.signIntent(action = action)
            assertTrue(assertIs<SignOutcome.Unsupported>(sendOnlyBridge.sign(prepared, intent)).signOnlyUnavailable)
            assertTrue(assertIs<SignOutcome.Unsupported>(sendOnlyBridge.sign(prepared, intent, SignRoute.SignAndSend)).signOnlyUnavailable)
            assertTrue(assertIs<SignOutcome.Unsupported>(sendOnlyBridge.sign(prepared, intent, SignRoute.PreferSignOnly)).signOnlyUnavailable)
        }
        val rejectIntent = WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject)
        assertTrue(assertIs<SignOutcome.Unsupported>(sendOnlyBridge.sign(prepared, rejectIntent)).signOnlyUnavailable)
        assertIs<SignOutcome.Sent>(sendOnlyBridge.sign(prepared, rejectIntent, SignRoute.PreferSignOnly))
        val cancelIntent = WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_cancel)
        assertIs<SignOutcome.Sent>(sendOnlyBridge.sign(prepared, cancelIntent, SignRoute.SignAndSend))
        assertEquals(2, sendOnlyChannel.signAndSendBytes.size)
    }

    @Test
    fun signOnlyPreservesPartialSignaturesAndRejectsAlteredResponses() = runTest {
        val template = WalletTestData.buildWireTx(
            feePayer = signer.publicKey,
            version = TxVersion.Legacy,
            signatures = listOf(WalletTestData.zeroSignature(), WalletTestData.zeroSignature()),
            extraSignerKeys = listOf(coSignerPair.publicKey),
        )
        val unsigned = coSignerPair.signTransaction(template, slot = 1)
        val properlySigned = signerPair.signTransaction(unsigned, slot = 0)
        val ourSig = signerPair.signTxMessage(unsigned)
        val prepared = WalletTestData.preparedTx(unsigned, signer)
        val intent = WalletTestData.signIntent()

        val okChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { properlySigned },
        )
        val signed = assertIs<SignOutcome.Signed>(
            simpleBridge(okChannel).first.sign(prepared, intent, SignRoute.SignOnly),
        )
        assertEquals(Base58.encode(ourSig), signed.signature)
        assertContentEquals(properlySigned, signed.transaction())

        // Altered message bytes.
        val alteredMessage = properlySigned.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 0x01).toByte() }
        val alteredMsgChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { alteredMessage },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(alteredMsgChannel).first.sign(prepared, intent, SignRoute.SignOnly))

        // Replaced pre-existing co-signer signature.
        val replacedCoSig = WalletTestData.buildWireTx(
            feePayer = signer.publicKey,
            version = TxVersion.Legacy,
            signatures = listOf(ourSig, WalletTestData.signature(88)),
            extraSignerKeys = listOf(coSignerPair.publicKey),
        )
        val replacedCoSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { replacedCoSig },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(replacedCoSigChannel).first.sign(prepared, intent, SignRoute.SignOnly))

        // Returned without our signature (all zeros).
        val missingOurSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { unsigned },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(missingOurSigChannel).first.sign(prepared, intent, SignRoute.SignOnly))

        // Returned with wrong-key signature or bogus non-zero bytes in slot 0.
        val wrongKeySigned = otherSignerPair.signTransaction(unsigned, slot = 0)
        val wrongKeyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { wrongKeySigned },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(wrongKeyChannel).first.sign(prepared, intent, SignRoute.SignOnly))

        val bogusSigTx = unsigned.copyOf().also { for (i in 1..64) it[i] = 1 }
        val bogusSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { bogusSigTx },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(bogusSigChannel).first.sign(prepared, intent, SignRoute.SignOnly))

        // Unverified / bogus co-signer signature when co-signer slot started empty.
        val bothEmpty = template
        val preparedBothEmpty = WalletTestData.preparedTx(bothEmpty, signer)
        val missingCoSigSigned = signerPair.signTransaction(bothEmpty, slot = 0)
        val missingCoSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { missingCoSigSigned },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(missingCoSigChannel).first.sign(preparedBothEmpty, intent, SignRoute.SignOnly))

        val badCoSigSigned = missingCoSigSigned.copyOf().also { for (i in 65..128) it[i] = 7 }
        val badCoSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { badCoSigSigned },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(badCoSigChannel).first.sign(preparedBothEmpty, intent, SignRoute.SignOnly))

        // Unparseable response.
        val garbageChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignTransactions = { byteArrayOf(0, 1, 2) },
        )
        assertIs<SignOutcome.Altered>(simpleBridge(garbageChannel).first.sign(prepared, intent, SignRoute.SignOnly))
    }

    @Test
    fun signHandlesOtherAccountStaleTokenAndRevokedAuthorization() = runTest {
        val tx = WalletTestData.buildWireTx(signer.publicKey)
        val prepared = WalletTestData.preparedTx(tx, signer)
        val intent = WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject)

        // Different account granted on reauthorize -> OtherAccount, never signs.
        val otherAccountChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(otherSigner), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { error("must not sign for wrong account") },
        )
        val otherOutcome = assertIs<SignOutcome.OtherAccount>(simpleBridge(otherAccountChannel).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertEquals(signer.address, otherOutcome.expected)
        assertEquals(listOf(otherSigner.address), otherOutcome.granted)

        // Stale token rejected -> retries authorize(null) in same association and signs.
        val staleChannel = FakeChannel(
            onAuthorize = { _, _, token ->
                if (token != null) throw WalletFailure.NotAuthorized()
                WalletGrant("tok-refreshed", listOf(signer), null)
            },
            onCapabilities = { defaultCaps },
            onSignAndSend = { release -> signerPair.signTxMessage(release.transaction()) },
        )
        val staleStore = connectedStore(authToken = "tok-old")
        val (staleBridge, staleTransport) = simpleBridge(staleChannel, store = staleStore)
        assertIs<SignOutcome.Sent>(staleBridge.sign(prepared, intent, SignRoute.SignAndSend))
        assertEquals(listOf("tok-old", null), staleChannel.authTokensSeen)
        assertEquals(1, staleTransport.associations)
        assertEquals("tok-refreshed", staleStore.load()?.authToken)

        // Authorization refused on retry too -> clears store, returns NotAuthorized.
        val revokedChannel = FakeChannel(
            onAuthorize = { _, _, _ -> throw WalletFailure.NotAuthorized() },
            onCapabilities = { defaultCaps },
        )
        val revokedStore = connectedStore()
        assertEquals(SignOutcome.NotAuthorized, simpleBridge(revokedChannel, store = revokedStore).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertNull(revokedStore.load())
    }

    @Test
    fun signMapsWalletFailuresEmptySigTimeoutsAndConcurrency() = runTest {
        val tx = WalletTestData.buildWireTx(signer.publicKey)
        val prepared = WalletTestData.preparedTx(tx, signer)
        val intent = WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject)

        suspend fun signWithFailure(beforeRequest: Boolean, failure: WalletFailure): SignOutcome {
            val channel = FakeChannel(
                onAuthorize = { _, _, _ ->
                    if (beforeRequest) throw failure else WalletGrant("tok-1", listOf(signer), null)
                },
                onCapabilities = { defaultCaps },
                onSignAndSend = { throw failure },
            )
            return simpleBridge(channel).first.sign(prepared, intent, SignRoute.SignAndSend)
        }

        assertEquals(SignOutcome.Declined, signWithFailure(false, WalletFailure.Declined()))
        assertEquals(SignOutcome.NoWallet, signWithFailure(true, WalletFailure.NoWallet()))
        assertIs<SignOutcome.Unsettled>(signWithFailure(false, WalletFailure.NotSubmitted("rpc down")))
        assertIs<SignOutcome.Failed>(signWithFailure(false, WalletFailure.InvalidPayload("bad tx")))
        assertIs<SignOutcome.Unsupported>(signWithFailure(false, WalletFailure.TooManyPayloads()))
        assertIs<SignOutcome.Failed>(signWithFailure(true, WalletFailure.Other("connect broke")))
        assertIs<SignOutcome.Unsettled>(signWithFailure(false, WalletFailure.Other("socket dropped")))

        // Empty (all-zero), bogus, wrong-key, or wrong-message signature from signAndSend ->
        // Unsettled (not retryable) and forgets the session's authorization.
        val zeroSigStore = connectedStore()
        val zeroSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { WalletTestData.zeroSignature() },
        )
        val zeroOut = assertIs<SignOutcome.Unsettled>(simpleBridge(zeroSigChannel, store = zeroSigStore).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertFalse(zeroOut.retryable)
        assertNull(zeroSigStore.load())

        val bogusSigStore = connectedStore()
        val bogusSigChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { ByteArray(64) { 1 } },
        )
        val bogusOut = assertIs<SignOutcome.Unsettled>(simpleBridge(bogusSigChannel, store = bogusSigStore).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertFalse(bogusOut.retryable)
        assertNull(bogusSigStore.load())

        val wrongKeyStore = connectedStore()
        val wrongKeyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { release -> otherSignerPair.signTxMessage(release.transaction()) },
        )
        val wrongKeyOut = assertIs<SignOutcome.Unsettled>(simpleBridge(wrongKeyChannel, store = wrongKeyStore).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertFalse(wrongKeyOut.retryable)
        assertNull(wrongKeyStore.load())

        val unrelatedMessageSig = signerPair.sign("unrelated transaction message".toByteArray())
        val wrongMsgStore = connectedStore()
        val wrongMsgChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { unrelatedMessageSig },
        )
        val wrongMsgOut = assertIs<SignOutcome.Unsettled>(simpleBridge(wrongMsgChannel, store = wrongMsgStore).first.sign(prepared, intent, SignRoute.SignAndSend))
        assertFalse(wrongMsgOut.retryable)
        assertNull(wrongMsgStore.load())

        // Timeout before requestSent vs after requestSent.
        val preTimeoutChannel = FakeChannel(
            onAuthorize = { _, _, _ ->
                delay(5_000L)
                WalletGrant("tok-1", listOf(signer), null)
            },
            onCapabilities = { defaultCaps },
        )
        val preTimeout = async {
            simpleBridge(preTimeoutChannel, timeouts = WalletTimeouts(sessionMillis = 1_000L))
                .first.sign(prepared, intent, SignRoute.SignAndSend)
        }
        advanceTimeBy(1_500L)
        assertEquals(SignOutcome.TimedOut(requestSent = false), preTimeout.await())

        val postTimeoutChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = {
                delay(5_000L)
                WalletTestData.signature(1)
            },
        )
        val postTimeout = async {
            simpleBridge(postTimeoutChannel, timeouts = WalletTimeouts(sessionMillis = 1_000L))
                .first.sign(prepared, intent, SignRoute.SignAndSend)
        }
        advanceTimeBy(1_500L)
        assertEquals(SignOutcome.TimedOut(requestSent = true), postTimeout.await())

        // Overlapping sign returns Busy.
        val blocker = CompletableDeferred<Unit>()
        val busyChannel = FakeChannel(
            onAuthorize = { _, _, _ -> WalletGrant("tok-1", listOf(signer), null) },
            onCapabilities = { defaultCaps },
            onSignAndSend = { release ->
                blocker.await()
                signerPair.signTxMessage(release.transaction())
            },
        )
        val (busyBridge, _) = simpleBridge(busyChannel)
        val first = async { busyBridge.sign(prepared, intent, SignRoute.SignAndSend) }
        kotlinx.coroutines.yield()
        assertEquals(SignOutcome.Busy, busyBridge.sign(prepared, intent, SignRoute.SignAndSend))
        assertFalse(first.isCompleted)
        blocker.complete(Unit)
        assertIs<SignOutcome.Sent>(first.await())
        assertTrue(first.isCompleted)
    }
}
