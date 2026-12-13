package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTestData
import com.opensquadron.app.wallet.WalletTransport
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.util.Base64
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.CLOCK_SYSVAR
import opensquadron.chaincore.rpc.MAX_CLOCK_SECONDS_GAP
import opensquadron.chaincore.rpc.MAX_SLOT_GAP
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.RpcTransportException
import opensquadron.chaincore.rpc.SYSVAR_OWNER
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

/**
 * Scripted-RPC JVM unit tests for AND-SEND:
 * - Bounded dual-endpoint transaction re-send rule ported from `task/FIX-SEND`
 * - Process restart durability during re-sending
 * - Chaincore Clock sysvar agreement rule wired through [TwoEndpointChainClockReader]
 */
class SignResendAndClockTest {

    private val primaryUrl = "https://rpc.alpha.example/rpc"
    private val secondaryUrl = "https://rpc.beta.test/rpc"

    private val repoRoot: Path = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private val vectorCases: Map<String, JsonObject> by lazy {
        val doc = Json.parseToJsonElement(
            repoRoot.resolve("packages/vectors/out/squads/accounts.json").toFile().readText(Charsets.UTF_8),
        ).jsonObject
        doc.getValue("cases").jsonArray.associateBy { it.jsonObject.getValue("name").jsonPrimitive.content }
            .mapValues { it.value.jsonObject }
    }

    private val vectorMultisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val vectorIndex = U64("9007199254740993")
    private val vectorMember2 = Address("HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz")
    private val liveMember2Pair = WalletTestData.keyPair(302)
    private val liveMember2 = Address(liveMember2Pair.address)
    private val member2Account = liveMember2Pair.account("Seed Vault")
    private val vectorProposalPda = SquadsPda.proposal(vectorMultisig.value, vectorIndex.value).pubkey
    private val vectorTxPda = SquadsPda.transaction(vectorMultisig.value, vectorIndex.value).pubkey
    private val blockhash = Base58.encode(ByteArray(32) { (it + 5).toByte() })
    private val signOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)

    private fun signedVoteSample(): Pair<ByteArray, Sig> {
        val unsigned = VoteBuilder.transaction(
            multisig = vectorMultisig.value,
            index = vectorIndex.value,
            member = liveMember2.value,
            vote = "approve",
            blockhash = blockhash,
            computeUnits = LiveSignChainGateway.VOTE_COMPUTE_FLOOR,
        )
        val signed = liveMember2Pair.signTransaction(unsigned.wire, slot = 0)
        val parsed = requireNotNull(TransactionWire.parse(signed))
        return signed to Sig(Base58.encode(parsed.signatures[0]))
    }

    @Test
    fun portedConstantsMatchWebFixSendAndClockRules() {
        assertEquals(2_000L, LiveSignChainGateway.DEFAULT_RESEND_INTERVAL_MS)
        assertEquals(120_000L, LiveSignChainGateway.DEFAULT_CONFIRM_TIMEOUT_MS)
        assertEquals(2_000L, LiveSignChainGateway.LIVE_POLL_INTERVAL_MS)
        assertEquals(4_000L, LiveSignChainGateway.LIVE_EXPIRY_POLL_INTERVAL_MS)
        assertEquals(8_000L, LiveSignChainGateway.LIVE_SEND_POLL_RPC_TIMEOUT_MS)
        assertEquals(150L, MAX_SLOT_GAP)
        assertEquals(150L, MAX_CLOCK_SECONDS_GAP)
        assertEquals(CLOCK_SYSVAR, TwoEndpointChainClockReader.CLOCK_SYSVAR)
        assertEquals(SYSVAR_OWNER, TwoEndpointChainClockReader.SYSVAR_OWNER)
    }

    @Test
    fun firstSendAcceptedAndDroppedLandsOnResend3WithIdenticalBytesAndIgnoredResendErrors(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val expectedB64 = Base64.getEncoder().encodeToString(signedBytes)

        val primarySent = Collections.synchronizedList(mutableListOf<String>())
        val secondarySent = Collections.synchronizedList(mutableListOf<String>())
        val primaryAttempts = AtomicInteger(0)
        val secondaryAttempts = AtomicInteger(0)
        val landed = AtomicBoolean(false)

        val transport = scriptedTransport(
            primary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        val tx = paramString(req, 0)
                        primarySent += tx
                        val attempt = primaryAttempts.incrementAndGet()
                        // Attempt 1 (first send) accepted & dropped; attempt 2 (re-send 1) errors (ignored & counted);
                        // attempt 3 (re-send 2) accepted & dropped; attempt 4 (re-send 3) lands on chain.
                        when (attempt) {
                            2 -> rpcError(req, -32005, "Node is behind")
                            4 -> {
                                landed.set(true)
                                rpcOk(req, JsonPrimitive(expectedSig.value))
                            }
                            else -> rpcOk(req, JsonPrimitive(expectedSig.value))
                        }
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                    )
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected primary ${methodOf(req)}")
                }
            },
            secondary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        val tx = paramString(req, 0)
                        secondarySent += tx
                        val attempt = secondaryAttempts.incrementAndGet()
                        if (attempt == 2) throw RpcTransportException("RPC HTTP status 503", httpStatus = 503)
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                    )
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected secondary ${methodOf(req)}")
                }
            },
        )

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            confirmPollIntervalMs = 10L,
            expiryPollIntervalMs = 20L,
            resendIntervalMs = 15L,
            confirmTimeoutMs = 2_000L,
        )

        val sendRes = assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
        assertEquals(expectedSig, sendRes.signature)

        val confirmed = assertIs<ConfirmResult.Confirmed>(
            gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes),
        )
        val stats = assertNotNull(confirmed.broadcast)
        assertTrue(stats.resendRounds >= 3, "expected at least 3 re-send rounds, got ${stats.resendRounds}")
        assertTrue(stats.resendErrors >= 2, "expected ignored re-send errors counted, got ${stats.resendErrors}")
        assertTrue(stats.resendAccepted >= 4, "expected accepted re-sends, got ${stats.resendAccepted}")
        assertFalse(stats.secondaryUnsupported)

        assertTrue(primarySent.size >= 4, "expected first send + 3 re-sends on primary, got ${primarySent.size}")
        assertTrue(secondarySent.size >= 4, "expected first send + 3 re-sends on secondary, got ${secondarySent.size}")
        assertTrue(primarySent.all { it == expectedB64 }, "every primary send must carry identical signed bytes")
        assertTrue(secondarySent.all { it == expectedB64 }, "every secondary send must carry identical signed bytes")

        // No further re-sends after confirmation.
        val totalAfterConfirm = primarySent.size + secondarySent.size
        delay(80L)
        assertEquals(totalAfterConfirm, primarySent.size + secondarySent.size)
    }

    @Test
    fun primaryRefusesAndSecondaryAcceptsSucceedsAndSecondaryUnsupportedSkipsSecondaryResends(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val expectedB64 = Base64.getEncoder().encodeToString(signedBytes)

        // Case 1: Primary refuses round 1 (-32002) while secondary accepts -> Sent, then confirms cleanly.
        run {
            val primarySent = Collections.synchronizedList(mutableListOf<String>())
            val secondarySent = Collections.synchronizedList(mutableListOf<String>())
            val landed = AtomicBoolean(false)

            val transport = scriptedTransport(
                primary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            primarySent += paramString(req, 0)
                            rpcError(req, -32002, "Transaction simulation failed: transient")
                        }
                        "getSignatureStatuses" -> rpcOk(
                            req,
                            contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                        )
                        "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                        else -> error("unexpected primary ${methodOf(req)}")
                    }
                },
                secondary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            secondarySent += paramString(req, 0)
                            if (secondarySent.size >= 2) landed.set(true)
                            rpcOk(req, JsonPrimitive(expectedSig.value))
                        }
                        "getSignatureStatuses" -> rpcOk(
                            req,
                            contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                        )
                        "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                        else -> error("unexpected secondary ${methodOf(req)}")
                    }
                },
            )
            val gateway = LiveSignChainGateway(
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                rpcTransport = transport,
                confirmPollIntervalMs = 10L,
                expiryPollIntervalMs = 20L,
                resendIntervalMs = 15L,
                confirmTimeoutMs = 1_500L,
            )

            val sent = assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
            assertEquals(expectedSig, sent.signature)
            val confirmed = assertIs<ConfirmResult.Confirmed>(
                gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes),
            )
            assertTrue((confirmed.broadcast?.resendRounds ?: 0) >= 1)
            assertTrue(primarySent.all { it == expectedB64 })
            assertTrue(secondarySent.all { it == expectedB64 })
        }

        // Case 2: Primary accepts, secondary refuses sendTransaction (-32601) -> secondary skipped on re-sends.
        run {
            val primarySends = AtomicInteger(0)
            val secondarySends = AtomicInteger(0)

            val transport = scriptedTransport(
                primary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            primarySends.incrementAndGet()
                            rpcOk(req, JsonPrimitive(expectedSig.value))
                        }
                        "getSignatureStatuses" -> rpcOk(
                            req,
                            contextual(JsonArray(listOf(if (primarySends.get() >= 3) confirmedStatus() else JsonNull))),
                        )
                        "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                        else -> error("unexpected primary ${methodOf(req)}")
                    }
                },
                secondary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            secondarySends.incrementAndGet()
                            rpcError(req, -32601, "Method not allowed")
                        }
                        "getSignatureStatuses" -> rpcOk(
                            req,
                            contextual(JsonArray(listOf(if (primarySends.get() >= 3) confirmedStatus() else JsonNull))),
                        )
                        "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                        else -> error("unexpected secondary ${methodOf(req)}")
                    }
                },
            )
            val gateway = LiveSignChainGateway(
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                rpcTransport = transport,
                confirmPollIntervalMs = 10L,
                expiryPollIntervalMs = 20L,
                resendIntervalMs = 15L,
                confirmTimeoutMs = 1_500L,
            )

            assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
            val confirmed = assertIs<ConfirmResult.Confirmed>(
                gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes),
            )
            assertTrue(primarySends.get() >= 3)
            assertEquals(1, secondarySends.get(), "secondary refusing sendTransaction must not be called on re-sends")
            assertEquals(true, confirmed.broadcast?.secondaryUnsupported)
        }
    }

    @Test
    fun everyFirstRoundSendFailsProducesExistingNotSentStateAndClearsPending(): Unit = runBlocking {
        val accounts = buildLiveVoteAccounts(approved = false)
        val primarySends = AtomicInteger(0)
        val secondarySends = AtomicInteger(0)

        val transport = scriptedTransport(
            primary = { req ->
                if (methodOf(req) == "sendTransaction") {
                    primarySends.incrementAndGet()
                    rpcError(req, -32002, "Transaction simulation failed: custom error")
                } else {
                    handleProposalRpc(req, accounts)
                }
            },
            secondary = { req ->
                if (methodOf(req) == "sendTransaction") {
                    secondarySends.incrementAndGet()
                    rpcError(req, -32601, "Method not allowed")
                } else {
                    handleProposalRpc(req, accounts)
                }
            },
        )

        val pendingStore = PendingSubmissionStore.inMemory()
        val walletCalls = AtomicInteger(0)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder = SignFlowStateHolder.live(
                scope = scope,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = singleSignWalletTransport(walletCalls),
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok", null, signOnlyCaps),
                ),
                pendingSubmissionStore = pendingStore,
                rpcTransport = transport,
                confirmPollIntervalMs = 10L,
                resendIntervalMs = 15L,
            )

            holder.approve(vectorMultisig, vectorIndex)
            withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Ready } }
            holder.onHoldProgress(1.0f)

            val done = withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Result } }
            val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(done.phase).outcome)
            assertEquals("Not sent", failed.headline)
            assertFalse(failed.unsettled)
            assertNull(failed.signature)
            assertEquals(1, walletCalls.get())
            assertEquals(1, primarySends.get())
            assertEquals(1, secondarySends.get())
            assertNull(pendingStore.load(vectorMultisig, vectorIndex, SignFlowAction.Approve, liveMember2))

            // Retry unlocks Ready without any stale pending lock.
            holder.retry()
            withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Ready } }

            // No stray re-sends happened after first-round definite refusal.
            delay(60L)
            assertEquals(1, primarySends.get())
            assertEquals(1, secondarySends.get())
        } finally {
            scope.cancel()
        }

        // AlreadyProcessed (-32002) is ambiguous (never definite refusal -> never "Not sent").
        val (signedBytes, _) = signedVoteSample()
        val alreadyProcessedTransport = scriptedTransport(
            primary = { req -> rpcError(req, -32002, "This transaction has already been processed") },
            secondary = { req -> rpcError(req, -32601, "Method not allowed") },
        )
        val gw = LiveSignChainGateway(primaryUrl, secondaryUrl, alreadyProcessedTransport)
        val ambiguous = assertIs<SendResult.Failure>(gw.sendSignedTransaction(signedBytes))
        assertFalse(ambiguous.definiteRefusal)
    }

    @Test
    fun confirmedOnFirstPollPerformsNoResend(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val primarySends = AtomicInteger(0)
        val secondarySends = AtomicInteger(0)

        val transport = scriptedTransport(
            primary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        primarySends.incrementAndGet()
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(confirmedStatus()))))
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected primary ${methodOf(req)}")
                }
            },
            secondary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        secondarySends.incrementAndGet()
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(confirmedStatus()))))
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected secondary ${methodOf(req)}")
                }
            },
        )

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            confirmPollIntervalMs = 10L,
            expiryPollIntervalMs = 20L,
            resendIntervalMs = 15L,
            confirmTimeoutMs = 1_500L,
        )

        assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
        val confirmed = assertIs<ConfirmResult.Confirmed>(
            gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes),
        )
        val stats = assertNotNull(confirmed.broadcast)
        assertEquals(0, stats.resendRounds)
        assertEquals(0, stats.resendAccepted)
        assertEquals(0, stats.resendErrors)
        assertEquals(1, primarySends.get())
        assertEquals(1, secondarySends.get())

        delay(80L)
        assertEquals(1, primarySends.get())
        assertEquals(1, secondarySends.get())
    }

    @Test
    fun expiryOnBothEndpointsStopsResendingAndFinalCheckAtConfirmCapResolvesExpired(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val lastValid = 295_000_160L

        // Part A: straddling expiry keeps re-sending; once BOTH endpoints pass lastValid, stops immediately.
        run {
            val primarySends = AtomicInteger(0)
            val secondarySends = AtomicInteger(0)
            val primaryHeight = AtomicLong(lastValid - 10L)
            val primarySlot = AtomicLong(318_000_150L)
            val secondaryHeight = AtomicLong(lastValid - 10L)
            val secondarySlot = AtomicLong(318_000_150L)

            val transport = scriptedTransport(
                primary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            val count = primarySends.incrementAndGet()
                            if (count == 2) {
                                // Only primary crosses expiry -> must NOT expire yet.
                                primaryHeight.set(lastValid + 5L)
                                primarySlot.set(318_000_170L)
                            } else if (count >= 3) {
                                // Secondary also crosses expiry -> now BOTH endpoints agree expired.
                                secondaryHeight.set(lastValid + 6L)
                                secondarySlot.set(318_000_171L)
                            }
                            rpcOk(req, JsonPrimitive(expectedSig.value))
                        }
                        "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                        "getEpochInfo" -> rpcOk(req, epochInfo(primaryHeight.get(), primarySlot.get()))
                        else -> error("unexpected primary ${methodOf(req)}")
                    }
                },
                secondary = { req ->
                    when (methodOf(req)) {
                        "sendTransaction" -> {
                            secondarySends.incrementAndGet()
                            rpcOk(req, JsonPrimitive(expectedSig.value))
                        }
                        "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                        "getEpochInfo" -> rpcOk(req, epochInfo(secondaryHeight.get(), secondarySlot.get()))
                        else -> error("unexpected secondary ${methodOf(req)}")
                    }
                },
            )

            val gateway = LiveSignChainGateway(
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                rpcTransport = transport,
                confirmPollIntervalMs = 10L,
                expiryPollIntervalMs = 20L,
                resendIntervalMs = 15L,
                confirmTimeoutMs = 2_000L,
            )

            assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
            val expired = assertIs<ConfirmResult.Expired>(
                gateway.confirmSignature(expectedSig, lastValid, signedBytes),
            )
            assertTrue(expired.primaryBlockHeight > lastValid)
            assertTrue(expired.secondaryBlockHeight > lastValid)
            assertTrue(primarySends.get() >= 3, "must not expire while only one endpoint passed lastValid")

            val primaryAtStop = primarySends.get()
            val secondaryAtStop = secondarySends.get()
            delay(80L)
            assertEquals(primaryAtStop, primarySends.get(), "re-sending must stop after expiry on both endpoints")
            assertEquals(secondaryAtStop, secondarySends.get(), "re-sending must stop after expiry on both endpoints")
        }

        // Part B: confirm cap reached -> final expiry check observes expiry on both endpoints and returns Expired.
        run {
            val epochChecks = AtomicInteger(0)
            val transport = scriptedTransport(
                primary = { req ->
                    when (methodOf(req)) {
                        "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                        "getEpochInfo" -> {
                            // First expiry check (t=0): still valid; final check at deadline: expired.
                            val c = epochChecks.incrementAndGet()
                            if (c <= 2) rpcOk(req, epochInfo(lastValid - 5L, 318_000_155L))
                            else rpcOk(req, epochInfo(lastValid + 5L, 318_000_170L))
                        }
                        "sendTransaction" -> rpcOk(req, JsonPrimitive(expectedSig.value))
                        else -> error("unexpected primary ${methodOf(req)}")
                    }
                },
                secondary = { req ->
                    when (methodOf(req)) {
                        "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                        "getEpochInfo" -> {
                            val c = epochChecks.incrementAndGet()
                            if (c <= 2) rpcOk(req, epochInfo(lastValid - 5L, 318_000_155L))
                            else rpcOk(req, epochInfo(lastValid + 5L, 318_000_170L))
                        }
                        "sendTransaction" -> rpcOk(req, JsonPrimitive(expectedSig.value))
                        else -> error("unexpected secondary ${methodOf(req)}")
                    }
                },
            )
            val gateway = LiveSignChainGateway(
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                rpcTransport = transport,
                confirmPollIntervalMs = 15L,
                expiryPollIntervalMs = 10_000L, // deliberately longer than confirmTimeoutMs so only t=0 + final check run
                resendIntervalMs = 50L,
                confirmTimeoutMs = 45L,
            )
            assertIs<ConfirmResult.Expired>(gateway.confirmSignature(expectedSig, lastValid, signedBytes))
        }
    }

    @Test
    fun failedTransactionOnChainStopsResendingAtOnce(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val primarySends = AtomicInteger(0)
        val secondarySends = AtomicInteger(0)
        val failedOnChain = AtomicBoolean(false)

        val errJson = Json.parseToJsonElement("""{"InstructionError":[0,{"Custom":6001}]}""")
        val transport = scriptedTransport(
            primary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        if (primarySends.incrementAndGet() >= 2) failedOnChain.set(true)
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (failedOnChain.get()) confirmedStatus(err = errJson) else JsonNull))),
                    )
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected primary ${methodOf(req)}")
                }
            },
            secondary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        secondarySends.incrementAndGet()
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (failedOnChain.get()) confirmedStatus(err = errJson) else JsonNull))),
                    )
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected secondary ${methodOf(req)}")
                }
            },
        )

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            confirmPollIntervalMs = 10L,
            expiryPollIntervalMs = 20L,
            resendIntervalMs = 15L,
            confirmTimeoutMs = 1_500L,
        )

        assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
        val failed = assertIs<ConfirmResult.Failed>(
            gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes),
        )
        assertNotNull(failed.status?.err)

        val pAfter = primarySends.get()
        val sAfter = secondarySends.get()
        delay(80L)
        assertEquals(pAfter, primarySends.get(), "must stop re-sending immediately on on-chain failure")
        assertEquals(sAfter, secondarySends.get(), "must stop re-sending immediately on on-chain failure")
    }

    @Test
    fun noResendAfterCancel(): Unit = runBlocking {
        val (signedBytes, expectedSig) = signedVoteSample()
        val primarySends = AtomicInteger(0)
        val secondarySends = AtomicInteger(0)

        val transport = scriptedTransport(
            primary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        primarySends.incrementAndGet()
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected primary ${methodOf(req)}")
                }
            },
            secondary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        secondarySends.incrementAndGet()
                        rpcOk(req, JsonPrimitive(expectedSig.value))
                    }
                    "getSignatureStatuses" -> rpcOk(req, contextual(JsonArray(listOf(JsonNull))))
                    "getEpochInfo" -> rpcOk(req, epochInfo(295_000_020L, 318_000_020L))
                    else -> error("unexpected secondary ${methodOf(req)}")
                }
            },
        )

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            confirmPollIntervalMs = 10L,
            expiryPollIntervalMs = 20L,
            resendIntervalMs = 15L,
            confirmTimeoutMs = 10_000L,
        )

        assertIs<SendResult.Sent>(gateway.sendSignedTransaction(signedBytes))
        val job = launch(Dispatchers.Default) {
            gateway.confirmSignature(expectedSig, 295_000_160L, signedBytes)
        }
        withTimeout(2_000L) {
            while (primarySends.get() < 3) delay(5L)
        }
        job.cancelAndJoin()

        val pAfterCancel = primarySends.get()
        val sAfterCancel = secondarySends.get()
        delay(100L)
        assertEquals(pAfterCancel, primarySends.get(), "no primary re-send may occur after cancel")
        assertEquals(sAfterCancel, secondarySends.get(), "no secondary re-send may occur after cancel")
    }

    @Test
    fun endToEndBytesIdenticalAcrossResendsAndProcessRestartReconcilesWithoutResendingOrResigning(): Unit = runBlocking {
        val activeAccounts = buildLiveVoteAccounts(approved = false)
        val approvedAccounts = buildLiveVoteAccounts(approved = true)
        val landed = AtomicBoolean(false)
        val sendPayloads = Collections.synchronizedList(mutableListOf<String>())

        val transport = scriptedTransport(
            primary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        val tx = paramString(req, 0)
                        sendPayloads += tx
                        val parsed = requireNotNull(TransactionWire.parse(Base64.getDecoder().decode(tx)))
                        rpcOk(req, JsonPrimitive(Base58.encode(parsed.signatures[0])))
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                    )
                    else -> handleProposalRpc(req, if (landed.get()) approvedAccounts else activeAccounts)
                }
            },
            secondary = { req ->
                when (methodOf(req)) {
                    "sendTransaction" -> {
                        val tx = paramString(req, 0)
                        sendPayloads += tx
                        val parsed = requireNotNull(TransactionWire.parse(Base64.getDecoder().decode(tx)))
                        rpcOk(req, JsonPrimitive(Base58.encode(parsed.signatures[0])))
                    }
                    "getSignatureStatuses" -> rpcOk(
                        req,
                        contextual(JsonArray(listOf(if (landed.get()) confirmedStatus() else JsonNull))),
                    )
                    else -> handleProposalRpc(req, if (landed.get()) approvedAccounts else activeAccounts)
                }
            },
        )

        val sharedKv = InMemoryLinkStore()
        val walletCalls1 = AtomicInteger(0)
        val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val persistedSig = try {
            val holder1 = SignFlowStateHolder.live(
                scope = scope1,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = singleSignWalletTransport(walletCalls1),
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok-1", null, signOnlyCaps),
                ),
                pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
                rpcTransport = transport,
                confirmPollIntervalMs = 15L,
                expiryPollIntervalMs = 30L,
                resendIntervalMs = 20L,
                confirmTimeoutMs = 10_000L,
            )

            holder1.approve(vectorMultisig, vectorIndex)
            withTimeout(5_000L) { holder1.state.first { it.phase is SignPhase.Ready } }
            holder1.onHoldProgress(1.0f)

            // Wait for first send + at least 1 re-send round while still in Sending.
            withTimeout(5_000L) {
                while (sendPayloads.size < 4) delay(5L)
            }
            assertEquals(1, walletCalls1.get(), "wallet must sign only once across re-sends")
            assertTrue(sendPayloads.all { it == sendPayloads.first() }, "every send must carry identical bytes")
            val pending = assertNotNull(
                PendingSubmissionStore.fromKeyValue(sharedKv)
                    .load(vectorMultisig, vectorIndex, SignFlowAction.Approve, liveMember2),
            )
            pending.signature
        } finally {
            // Simulate process death during re-sending.
            scope1.cancel()
        }

        // After process death, wait briefly to confirm re-sending stopped, then snapshot send count.
        delay(60L)
        val sendsAtDeath = sendPayloads.size
        delay(60L)
        assertEquals(sendsAtDeath, sendPayloads.size, "no re-sends after process death")

        // New process with same durable store reconciles read-only: 0 wallet calls, 0 sendTransaction calls.
        val walletCalls2 = AtomicInteger(0)
        val refusingWallet = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                walletCalls2.incrementAndGet()
                error("must not open wallet while durable pending record is unsettled")
            }
        }
        val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder2 = SignFlowStateHolder.live(
                scope = scope2,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = refusingWallet,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok-1", null, signOnlyCaps),
                ),
                pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
                rpcTransport = transport,
                confirmPollIntervalMs = 15L,
                resendIntervalMs = 20L,
            )
            holder2.approve(vectorMultisig, vectorIndex)
            val unsettledState = withTimeout(5_000L) { holder2.state.first { it.phase is SignPhase.Result } }
            val unsettled = assertIs<SignResultOutcome.Failed>(
                assertIs<SignPhase.Result>(unsettledState.phase).outcome,
            )
            assertTrue(unsettled.unsettled)
            assertEquals(persistedSig, unsettled.signature)
            assertEquals(0, walletCalls2.get())
            assertEquals(sendsAtDeath, sendPayloads.size, "restart reconciliation must not re-send")

            // Once landed on both endpoints, retry clears pending and confirms with 0 wallet calls & 0 sends.
            landed.set(true)
            holder2.retry()
            val confirmedState = withTimeout(5_000L) {
                holder2.state.first { (it.phase as? SignPhase.Result)?.outcome is SignResultOutcome.Confirmed }
            }
            val confirmed = assertIs<SignResultOutcome.Confirmed>(
                assertIs<SignPhase.Result>(confirmedState.phase).outcome,
            )
            assertEquals(persistedSig, confirmed.signature)
            assertEquals(0, walletCalls2.get())
            assertEquals(sendsAtDeath, sendPayloads.size)
            assertNull(
                PendingSubmissionStore.fromKeyValue(sharedKv)
                    .load(vectorMultisig, vectorIndex, SignFlowAction.Approve, liveMember2),
            )
        } finally {
            scope2.cancel()
        }
    }

    @Test
    fun gatewayClockReaderEnforcesChaincoreClockRuleAllCases(): Unit = runBlocking {
        var firstClockAccount: JsonElement = rpcAccount(clockBytes(1000L, 700L, 1_800_000_000L), SYSVAR_OWNER)
        var secondClockAccount: JsonElement = rpcAccount(clockBytes(1001L, 700L, 1_800_000_001L), SYSVAR_OWNER)
        var firstCtxSlot = 1000L
        var secondCtxSlot = 1000L

        val transport = scriptedTransport(
            primary = { req -> rpcOk(req, contextual(JsonArray(listOf(firstClockAccount)), slot = firstCtxSlot)) },
            secondary = { req -> rpcOk(req, contextual(JsonArray(listOf(secondClockAccount)), slot = secondCtxSlot)) },
        )
        val rpc = SolanaRpc(primaryUrl, secondaryUrl, transport)
        val reader = TwoEndpointChainClockReader(rpc, commitment = "confirmed", ioDispatcher = Dispatchers.Unconfined)

        // Within tolerance and endpoints swapped -> earlier clock chosen.
        val ok1 = assertIs<ClockReadResult.Success>(reader.readVerifiedClock())
        assertEquals(1000L, ok1.slot)
        assertEquals(700L, ok1.epoch)
        assertEquals(1_800_000_000L, ok1.unixTimestampSec)

        val tmp = firstClockAccount
        firstClockAccount = secondClockAccount
        secondClockAccount = tmp
        val okSwapped = assertIs<ClockReadResult.Success>(reader.readVerifiedClock())
        assertEquals(1000L, okSwapped.slot)
        assertEquals(1_800_000_000L, okSwapped.unixTimestampSec)

        // Exactly at tolerances (slot gap 150, time gap 150 s, context slot gap 150).
        firstClockAccount = rpcAccount(clockBytes(1000L, 700L, 1_800_000_000L), SYSVAR_OWNER)
        secondClockAccount = rpcAccount(clockBytes(1150L, 700L, 1_800_000_150L), SYSVAR_OWNER)
        secondCtxSlot = 1150L
        assertEquals(1_800_000_000L, assertIs<ClockReadResult.Success>(reader.readVerifiedClock()).unixTimestampSec)

        // Context slot gap 151 -> Failure (enforced by chaincore SolanaRpc.readClock).
        secondCtxSlot = 1151L
        assertIs<ClockReadResult.Failure>(reader.readVerifiedClock())
        secondCtxSlot = 1000L

        // Clock slot gap 151 -> Mismatch.
        secondClockAccount = rpcAccount(clockBytes(1151L, 700L, 1_800_000_001L), SYSVAR_OWNER)
        assertIs<ClockReadResult.Mismatch>(reader.readVerifiedClock())

        // Clock time gap 151 s -> Mismatch.
        secondClockAccount = rpcAccount(clockBytes(1001L, 700L, 1_800_000_151L), SYSVAR_OWNER)
        assertIs<ClockReadResult.Mismatch>(reader.readVerifiedClock())

        // Integer bound > 2^53 - 1 -> Mismatch.
        secondClockAccount = rpcAccount(clockBytes(9_007_199_254_740_992L, 700L, 1_800_000_000L), SYSVAR_OWNER)
        assertIs<ClockReadResult.Mismatch>(reader.readVerifiedClock())

        // Malformed data (32 bytes) -> Mismatch.
        secondClockAccount = rpcAccount(ByteArray(32), SYSVAR_OWNER)
        assertIs<ClockReadResult.Mismatch>(reader.readVerifiedClock())

        // Same domain and processed commitment fail closed before hitting network.
        val sameDomainReader = TwoEndpointChainClockReader(
            SolanaRpc("https://a.one.example/rpc", "https://b.one.example/rpc", transport),
            commitment = "confirmed",
            ioDispatcher = Dispatchers.Unconfined,
        )
        assertIs<ClockReadResult.Failure>(sameDomainReader.readVerifiedClock())

        val processedReader = TwoEndpointChainClockReader(
            rpc,
            commitment = "processed",
            ioDispatcher = Dispatchers.Unconfined,
        )
        assertIs<ClockReadResult.Failure>(processedReader.readVerifiedClock())
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    @Test
    fun changedClusterBlocksSignAndRecoveryBeforeAnySensitiveRequest(): Unit = runBlocking {
        val (bytes, signature) = signedVoteSample()
        val calls = mutableListOf<String>()
        val gateway = LiveSignChainGateway(primaryUrl, secondaryUrl, RpcTransport { endpoint, body ->
            val req = Json.parseToJsonElement(body).jsonObject
            calls += methodOf(req)
            val value = if (endpoint.host == "rpc.alpha.example") {
                "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
            } else "EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
            rpcOk(req, JsonPrimitive(value)).toString()
        })
        val multisig = Address(Base58.encode(ByteArray(32) { 2 }))
        val read = assertIs<SignReadResult.Failure>(gateway.readVerifiedProposal(multisig, U64("1")))
        assertEquals("NETWORK_UNVERIFIED", read.code)
        val refused = assertIs<SendResult.Failure>(gateway.sendSignedTransaction(bytes))
        assertEquals(true, refused.definiteRefusal)
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(signature, 700L))
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatusWithoutExpiry(signature))
        assertIs<ConfirmResult.Unknown>(gateway.confirmSignature(signature, 700L, bytes))
        assertTrue(runCatching { gateway.expiredDispatchSlot(700L) }.isFailure)
        assertEquals(List(12) { "getGenesisHash" }, calls)
    }

    @Test
    fun missingReceiptExpiryRequiresTwoFinalizedHeightsAndUsesTheLaterSlot(): Unit = runBlocking {
        var secondHeight = 295_000_020L
        val calls = mutableListOf<String>()
        fun height(req: JsonObject, height: Long, slot: Long): JsonObject {
            calls += methodOf(req)
            assertEquals("getEpochInfo", methodOf(req))
            assertEquals("finalized", req.getValue("params").jsonArray.single().jsonObject
                .getValue("commitment").jsonPrimitive.content)
            return rpcOk(req, epochInfo(height, slot))
        }
        val transport = scriptedTransport(
            primary = { height(it, 295_000_021L, 318_000_021L) },
            secondary = { height(it, secondHeight, 318_000_020L) },
        )
        val gateway = LiveSignChainGateway(primaryUrl, secondaryUrl, transport)
        assertNull(gateway.expiredDispatchSlot(295_000_020L))
        assertEquals(318_000_021L, gateway.expiredDispatchSlot(295_000_019L))
        secondHeight = 295_000_500L
        assertNull(gateway.expiredDispatchSlot(295_000_019L))
        assertEquals(List(6) { "getEpochInfo" }, calls)
    }

    private fun scriptedTransport(
        primary: (JsonObject) -> JsonObject,
        secondary: (JsonObject) -> JsonObject,
    ): RpcTransport = RpcTransport { endpoint: URI, body: String ->
        val req = Json.parseToJsonElement(body).jsonObject
        if (methodOf(req) == "getGenesisHash") {
            return@RpcTransport rpcOk(req, JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")).toString()
        }
        val reply = if (endpoint.host == "rpc.alpha.example") primary(req) else secondary(req)
        reply.toString()
    }

    private fun methodOf(req: JsonObject): String = req.getValue("method").jsonPrimitive.content

    private fun paramString(req: JsonObject, index: Int): String =
        req.getValue("params").jsonArray[index].jsonPrimitive.content

    private fun rpcOk(req: JsonObject, result: JsonElement): JsonObject = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", req.getValue("id"))
        put("result", result)
    }

    private fun rpcError(req: JsonObject, code: Long, message: String): JsonObject = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", req.getValue("id"))
        put("error", buildJsonObject {
            put("code", code)
            put("message", message)
        })
    }

    private fun contextual(value: JsonElement, slot: Long = 318_000_010L): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", value)
    }

    private fun confirmedStatus(
        err: JsonElement = JsonNull,
        slot: Long = 318_000_020L,
        status: String = "confirmed",
    ): JsonObject = buildJsonObject {
        put("slot", slot)
        put("confirmations", if (status == "finalized") JsonNull else JsonPrimitive(10L))
        put("err", err)
        put("confirmationStatus", status)
    }

    private fun epochInfo(blockHeight: Long, slot: Long): JsonObject = buildJsonObject {
        put("absoluteSlot", slot)
        put("blockHeight", blockHeight)
        put("epoch", 700L)
        put("slotIndex", 10_000L)
        put("slotsInEpoch", 432_000L)
    }

    private fun clockBytes(slot: Long, epoch: Long, unixTimestampSec: Long): ByteArray {
        val buf = ByteBuffer.allocate(40).order(ByteOrder.LITTLE_ENDIAN)
        buf.putLong(0, slot)
        buf.putLong(8, 0L)
        buf.putLong(16, epoch)
        buf.putLong(24, 0L)
        buf.putLong(32, unixTimestampSec)
        return buf.array()
    }

    private fun rpcAccount(data: ByteArray, owner: String, executable: Boolean = false): JsonObject = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("executable", executable)
        put("lamports", 1_000_000L)
        put("owner", owner)
        put("rentEpoch", 0L)
    }

    private fun buildLiveVoteAccounts(approved: Boolean): Map<String, JsonObject> {
        val oldKey = Base58.address(vectorMember2.value)
        val newKey = liveMember2Pair.publicKey
        val multisigBytes = replaceKeyBytes(vectorBytes("multisig_rent_some"), oldKey, newKey)
        val proposalBytes = replaceKeyBytes(
            vectorBytes(if (approved) "proposal_approved" else "proposal_active"),
            oldKey,
            newKey,
        )
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")
        return mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(proposalBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
            CLOCK_SYSVAR to rpcAccount(clockBytes(318_000_010L, 700L, 1_700_000_100L), SYSVAR_OWNER),
        )
    }

    private fun handleProposalRpc(req: JsonObject, accounts: Map<String, JsonObject>): JsonObject {
        val params = req.getValue("params").jsonArray
        return when (methodOf(req)) {
            "getMultipleAccounts" -> {
                val keys = params[0].jsonArray.map { it.jsonPrimitive.content }
                rpcOk(req, contextual(JsonArray(keys.map { accounts[it] ?: JsonNull })))
            }
            "getEpochInfo" -> rpcOk(req, epochInfo(295_000_010L, 318_000_010L))
            "getLatestBlockhash" -> rpcOk(
                req,
                contextual(buildJsonObject {
                    put("blockhash", blockhash)
                    put("lastValidBlockHeight", 295_000_160L)
                }),
            )
            else -> rpcOk(req, contextual(JsonNull))
        }
    }

    private fun singleSignWalletTransport(counter: AtomicInteger): WalletTransport = object : WalletTransport {
        override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
            val channel = object : WalletChannel {
                override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                    WalletGrant("tok", listOf(member2Account), null)

                override suspend fun capabilities() = signOnlyCaps

                override suspend fun signAndSend(release: Release): ByteArray =
                    error("approve must use signTransactions")

                override suspend fun signTransactions(release: Release): ByteArray {
                    counter.incrementAndGet()
                    return liveMember2Pair.signTransaction(release.transaction(), slot = 0)
                }
            }
            return channel.block()
        }
    }

    private fun vectorBytes(name: String): ByteArray {
        val hex = vectorCases.getValue(name).getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content
        val out = ByteArrayOutputStream(hex.length / 2)
        var i = 0
        while (i < hex.length) {
            out.write(hex.substring(i, i + 2).toInt(16))
            i += 2
        }
        return out.toByteArray()
    }

    private fun replaceKeyBytes(source: ByteArray, oldKey: ByteArray, newKey: ByteArray): ByteArray {
        val out = source.copyOf()
        var i = 0
        while (i + oldKey.size <= out.size) {
            if ((0 until oldKey.size).all { out[i + it] == oldKey[it] }) {
                newKey.copyInto(out, i)
                i += oldKey.size
            } else {
                i++
            }
        }
        return out
    }
}
