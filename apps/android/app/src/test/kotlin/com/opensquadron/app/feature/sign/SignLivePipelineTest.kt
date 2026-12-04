package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletAccount
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTransport
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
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
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCollateral
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.SettlementRefundPending
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.model.VerifiedReadAccountsItem
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import org.junit.After
import org.junit.Before
import org.junit.Test

/**
 * End-to-end offline tests driving [SignFlowStateHolder.live], [LiveSignChainGateway],
 * [com.opensquadron.app.data.live.VerifiedChainReader], [TwoEndpointChainClockReader],
 * [SignTransactionVerifier], and [LiveJupiterSettlementTracker] against two independent
 * MockWebServer JSON-RPC endpoints using the committed golden vector bytes.
 */
class SignLivePipelineTest {

    private val primaryServer = MockWebServer()
    private val secondaryServer = MockWebServer()
    private val primaryUrl = "https://rpc.alpha.example/rpc"
    private val secondaryUrl = "https://rpc.beta.test/rpc"
    private val httpTransport = HttpRpcTransport(connectTimeoutMs = 2000, readTimeoutMs = 2000)

    private val rpcTransport = RpcTransport { endpoint, body ->
        val server = if (endpoint.host == "rpc.alpha.example") primaryServer else secondaryServer
        httpTransport.post(URI(server.url("/rpc").toString()), body)
    }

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
    private val vectorMember1 = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
    private val vectorMember2 = Address("HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz")
    private val vectorProposalPda = SquadsPda.proposal(vectorMultisig.value, vectorIndex.value).pubkey
    private val vectorTxPda = SquadsPda.transaction(vectorMultisig.value, vectorIndex.value).pubkey
    private val blockhash = Base58.encode(ByteArray(32) { (it + 5).toByte() })

    private val member2Account: WalletAccount by lazy {
        WalletAccount(Base58.address(vectorMember2.value), "Seed Vault")
    }

    private var primaryHandler: (JsonObject) -> JsonObject = { rpcResult(it, contextual(JsonNull)) }
    private var secondaryHandler: (JsonObject) -> JsonObject = { rpcResult(it, contextual(JsonNull)) }

    @Before
    fun setUp() {
        primaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val req = Json.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                return MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody(primaryHandler(req).toString())
            }
        }
        secondaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val req = Json.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                return MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody(secondaryHandler(req).toString())
            }
        }
        primaryServer.start()
        secondaryServer.start()
    }

    @After
    fun tearDown() {
        primaryServer.shutdown()
        secondaryServer.shutdown()
    }

    @Test
    fun liveTwoEndpointApproveThenExecuteAfterTimeLockOverMockRpc(): Unit = runBlocking {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val proposalActiveBytes = vectorBytes("proposal_active")
        val proposalApprovedBytes = vectorBytes("proposal_approved")
        val proposalExecutedBytes = vectorBytes("proposal_executed")
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")

        var currentProposalBytes = proposalActiveBytes
        var primaryClockSec = 1_700_000_100L
        var secondaryClockSec = 1_700_000_095L
        var simErr: JsonElement = JsonNull
        var simUnits = 130_000L
        var simLogs: List<String> = emptyList()

        fun buildAccounts(clockSec: Long): Map<String, JsonObject> = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(currentProposalBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(slot = 318_000_010L, epoch = 700L, unixTimestampSec = clockSec),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )

        primaryHandler = { req ->
            handleRpc(req, buildAccounts(primaryClockSec), simErr, simUnits, simLogs)
        }
        secondaryHandler = { req ->
            handleRpc(req, buildAccounts(secondaryClockSec), simErr, simUnits, simLogs)
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            var sigSeed = 1
            val sessions = mutableListOf<Int>()
            val transport = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                    var sent = 0
                    val channel = object : WalletChannel {
                        override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                            WalletGrant("tok-live", listOf(member2Account), null)

                        override suspend fun capabilities() = WalletCapabilities(
                            maxTransactionsPerRequest = 1,
                            versions = setOf(TxVersion.Legacy, TxVersion.V0),
                            signAndSend = true,
                            signTransactions = false,
                        )

                        override suspend fun signAndSend(release: Release): ByteArray {
                            sent++
                            currentProposalBytes = if (currentProposalBytes.contentEquals(proposalActiveBytes)) {
                                proposalApprovedBytes
                            } else {
                                proposalExecutedBytes
                            }
                            return ByteArray(64) { ((it + sigSeed++ * 13) % 251 + 1).toByte() }
                        }

                        override suspend fun signTransactions(release: Release): ByteArray = error("unused")
                    }
                    return try {
                        channel.block()
                    } finally {
                        sessions += sent
                    }
                }
            }

            val store = MemoryAuthorizationStore(
                Authorization(
                    walletPackage = "com.solanamobile.seedvault.wallet",
                    account = member2Account,
                    authToken = "tok-live",
                    walletUriBase = null,
                    capabilities = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, false),
                ),
            )

            val holder = SignFlowStateHolder.live(
                scope = scope,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = transport,
                authorizationStore = store,
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
            )

            // 1. Approve active proposal using real VerifiedChainReader + VoteBuilder + SignTransactionVerifier.
            holder.approve(vectorMultisig, vectorIndex)
            val approveReady = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Ready }
            }
            assertTrue(approveReady.hold.enabled)
            assertTrue(approveReady.proposal?.accountsMatch == true)
            assertEquals("Vault 0", approveReady.proposal?.fromDisplay)
            assertTrue(approveReady.proposal?.amountDisplay!!.contains("SOL"))

            holder.onHoldProgress(1.0f)
            val approveDone = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Result }
            }
            val approveConfirmed = assertIs<SignResultOutcome.Confirmed>(
                assertIs<SignPhase.Result>(approveDone.phase).outcome,
            )
            assertEquals("Approved", approveConfirmed.resultWord)
            assertEquals(listOf(1), sessions)

            // 2. Execute while chain Clock is before approvedAt (1700000002) + timeLock (3600) = 1700003602.
            // Secondary endpoint reports earlier timestamp 1700000095 -> Clock rule uses 1700000095.
            holder.execute(vectorMultisig, vectorIndex)
            val locked = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Blocked }
            }
            val timeLocked = assertIs<SignBlock.TimeLocked>(assertIs<SignPhase.Blocked>(locked.phase).block)
            assertTrue(timeLocked.remainingMs >= 3_500_000L)
            assertFalse(locked.hold.enabled)

            // 3. Advance both endpoints' Clocks past 1700003602, but fail execute simulation with Jupiter 6015.
            primaryClockSec = 1_700_003_700L
            secondaryClockSec = 1_700_003_695L
            simErr = Json.parseToJsonElement("{\"InstructionError\":[1,{\"Custom\":6015}]}")
            simLogs = listOf("Program log: Position request not filled yet")
            holder.retry()
            val execBlocked = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Blocked }
            }
            val simFailed = assertIs<SignBlock.ExecuteCheckFailed>(assertIs<SignPhase.Blocked>(execBlocked.phase).block)
            assertEquals(SimReason.V_notFilledYet, simFailed.reason)
            assertFalse(execBlocked.hold.enabled)

            // 4. Simulation succeeds -> builds v0 ExecuteBuilder tx, verifies, signs in wallet session #2.
            simErr = JsonNull
            simUnits = 400_000L // 1.2x headroom = 480_000 CU
            simLogs = emptyList()
            holder.retry()
            val execReady = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Ready }
            }
            assertTrue(execReady.executeCheckPassed)
            assertTrue(execReady.hold.enabled)
            assertEquals(400_000L, execReady.proposal?.executeCheck?.unitsConsumed)

            holder.onHoldProgress(1.0f)
            val execDone = withTimeout(5_000L) {
                holder.state.first { it.phase is SignPhase.Result }
            }
            val execConfirmed = assertIs<SignResultOutcome.Confirmed>(
                assertIs<SignPhase.Result>(execDone.phase).outcome,
            )
            assertEquals("Executed", execConfirmed.resultWord)
            assertEquals(ProposalStatus.V_executed, execConfirmed.proposalAfter?.status)
            assertEquals(listOf(1, 1), sessions)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun liveByteMismatchAndClockSkewLockHold(): Unit = runBlocking {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val proposalActiveBytes = vectorBytes("proposal_active")
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")
        val alteredVaultTx = vaultTxBytes.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 1).toByte() }

        val primaryAccounts = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(proposalActiveBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_100L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )
        val mismatchedSecondary = primaryAccounts + (vectorTxPda to rpcAccount(alteredVaultTx, SquadsAccounts.PROGRAM_ID))

        primaryHandler = { req -> handleRpc(req, primaryAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, mismatchedSecondary, JsonNull, 130_000L, emptyList()) }

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = rpcTransport,
        )
        val mismatch = assertIs<SignReadResult.EndpointMismatch>(
            gateway.readVerifiedProposal(vectorMultisig, vectorIndex),
        )
        assertEquals(listOf(primaryUrl, secondaryUrl), mismatch.endpoints)

        // Matching Squads accounts, but Clock skew > 150 seconds -> also EndpointMismatch!
        val skewedSecondary = primaryAccounts + (
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_400L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            )
        )
        secondaryHandler = { req -> handleRpc(req, skewedSecondary, JsonNull, 130_000L, emptyList()) }
        assertIs<SignReadResult.EndpointMismatch>(
            gateway.readVerifiedProposal(vectorMultisig, vectorIndex),
        )
    }

    @Test
    fun signTransactionVerifierRefusesTamperedTransactions() {
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")
        val extracted = SignCrypto.extractCanonicalPayload(vaultTxBytes)
        val evidence = VerifiedEvidenceStore().apply {
            record(vectorMultisig, vectorIndex, vaultTxBytes)
        }
        val verifier = SignTransactionVerifier(evidence)
        val validTx = VoteBuilder.transaction(
            multisig = vectorMultisig.value,
            index = vectorIndex.value,
            member = vectorMember2.value,
            vote = "approve",
            blockhash = blockhash,
            computeUnits = 50_000,
        )
        val validPrepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(validTx.wire),
            purpose = PreparedTxPurpose.V_proposal_vote,
            multisig = vectorMultisig,
            transactionIndex = vectorIndex,
            feePayer = vectorMember2,
            requiredSigners = listOf(vectorMember2),
            squadsInstructions = listOf("proposal_approve"),
            preludePrograms = emptyList(),
            computeUnitLimit = 50_000L,
            heapBytes = null,
            lastValidBlockHeight = 400_000_000L,
        )
        val validIntent = opensquadron.chaincore.model.SignIntent(
            action = opensquadron.chaincore.model.SignAction.V_approve,
            multisig = vectorMultisig,
            vaultIndex = 0L,
            transactionIndex = vectorIndex,
            payloadHash = SignCrypto.sha256Hex(extracted.payload),
        )

        // Baseline passes.
        assertIs<VerifierVerdict.Pass>(verifier.verify(validPrepared, vectorMember2.value, validIntent))

        // 1. Tampered payload hash -> declarationMismatch.
        val badHashIntent = validIntent.copy(payloadHash = "0".repeat(64))
        assertEquals(
            "declarationMismatch",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(validPrepared, vectorMember2.value, badHashIntent)).code,
        )

        // 2. Wrong connected signer / fee payer -> wrongFeePayer.
        assertEquals(
            "wrongFeePayer",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(validPrepared, vectorMember1.value, validIntent)).code,
        )

        // 3. Trailing byte appended -> trailingBytes.
        val trailingPrepared = validPrepared.copy(
            txB64 = Base64.getEncoder().encodeToString(validTx.wire + byteArrayOf(0)),
        )
        assertEquals(
            "trailingBytes",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(trailingPrepared, vectorMember2.value, validIntent)).code,
        )

        // 4. Priority fee above 0.005 SOL ceiling -> priorityFeeTooHigh.
        val expensiveTx = VoteBuilder.transaction(
            multisig = vectorMultisig.value,
            index = vectorIndex.value,
            member = vectorMember2.value,
            vote = "approve",
            blockhash = blockhash,
            computeUnits = 1_000_000,
            microLamports = "6000000", // 6_000_000 lamports = 0.006 SOL > 0.005 SOL ceiling
        )
        val expensivePrepared = validPrepared.copy(
            txB64 = Base64.getEncoder().encodeToString(expensiveTx.wire),
            computeUnitLimit = 1_000_000L,
        )
        assertEquals(
            "priorityFeeTooHigh",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(expensivePrepared, vectorMember2.value, validIntent)).code,
        )

        // 5. Wrong Squads instruction for intent (reject tx submitted under approve intent).
        val rejectTx = VoteBuilder.transaction(
            multisig = vectorMultisig.value,
            index = vectorIndex.value,
            member = vectorMember2.value,
            vote = "reject",
            blockhash = blockhash,
            computeUnits = 50_000,
        )
        val wrongSquads = validPrepared.copy(
            txB64 = Base64.getEncoder().encodeToString(rejectTx.wire),
            squadsInstructions = listOf("proposal_reject"),
        )
        assertEquals(
            "squadsInstructionNotAllowed",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(wrongSquads, vectorMember2.value, validIntent)).code,
        )

        // 6. Disallowed program injected -> instructionNotAllowed.
        val evilIx = TransactionInstruction(
            programId = Programs.SYSTEM,
            accounts = listOf(
                AccountMeta(vectorMember2.value, isSigner = true, isWritable = true),
                AccountMeta(vectorMember1.value, isSigner = false, isWritable = true),
            ),
            data = ByteArray(12),
        )
        val mixedTx = SolanaWire.legacy(
            feePayer = vectorMember2.value,
            blockhash = blockhash,
            instructions = listOf(
                ComputeBudget.unitLimit(50_000),
                VoteBuilder.approve(vectorMultisig.value, vectorIndex.value, vectorMember2.value),
                evilIx,
            ),
        )
        val mixedPrepared = validPrepared.copy(txB64 = Base64.getEncoder().encodeToString(mixedTx.wire))
        assertEquals(
            "instructionNotAllowed",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(mixedPrepared, vectorMember2.value, validIntent)).code,
        )

        // 7. Pre-signed signature slot -> unexpectedSignature.
        val signedWire = validTx.wire.copyOf().also { it[1] = 1 }
        val preSignedPrepared = validPrepared.copy(txB64 = Base64.getEncoder().encodeToString(signedWire))
        assertEquals(
            "unexpectedSignature",
            assertIs<VerifierVerdict.Refuse>(verifier.verify(preSignedPrepared, vectorMember2.value, validIntent)).code,
        )
    }

    @Test
    fun liveJupiterSettlementTrackerDecodesBinaryAccountsAcrossBothEndpoints(): Unit = runBlocking {
        val vault0 = SquadsPda.vault(vectorMultisig.value, 0).pubkey
        val solCustody = LiveJupiterSettlementTracker.CUSTODIES.getValue("SOL")
        val usdcCustody = LiveJupiterSettlementTracker.USDC_CUSTODY
        val positionPda = LiveJupiterSettlementTracker.derivePositionPda(vault0, solCustody, usdcCustody, Side.V_short)
        val counterLe = LiveJupiterSettlementTracker.u64LeBytes(BigInteger("3"))
        val requestPda = LiveJupiterSettlementTracker.deriveRequestPda(positionPda, counterLe, increase = true)

        val openAction = DecodedActionPerpOpen(
            venue = VenueId.V_jupiter,
            market = "SOL",
            side = Side.V_short,
            sizeUsd = Exact("130.00"),
            collateral = DecodedActionPerpOpenCollateral(
                asset = AssetRef(AssetMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "USDC", 6L),
                amount = Exact("26.00"),
            ),
            limitPrice = Exact("129.00"),
            settle = SettleMode.V_keeper,
            account = Address(positionPda),
        )
        val snapshot = jupiterSnapshot(U64("3"), openAction)
        val poolBytes = encodeJupiterPool(requestLifetimeSec = 45L)
        val initialPosBytes = encodeJupiterPosition(
            owner = vault0,
            custody = solCustody,
            collateralCustody = usdcCustody,
            side = Side.V_short,
            sizeUsdRaw = 0L,
            updatedAtSec = 1_700_000_000L,
        )
        val pendingReqBytes = encodeJupiterRequest(
            owner = vault0,
            custody = solCustody,
            position = positionPda,
            openedAtSec = 1_700_000_100L,
            sizeUsdDelta = 130_000_000L,
            increase = true,
            side = Side.V_short,
            executed = false,
            counter = 3L,
        )

        var primaryAccounts = mapOf(
            requestPda to rpcAccount(pendingReqBytes, JupiterRequests.PROGRAM),
            positionPda to rpcAccount(initialPosBytes, JupiterRequests.PROGRAM),
            LiveJupiterSettlementTracker.POOL to rpcAccount(poolBytes, JupiterRequests.PROGRAM),
        )
        var secondaryAccounts = primaryAccounts

        primaryHandler = { req -> handleRpc(req, primaryAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, secondaryAccounts, JsonNull, 130_000L, emptyList()) }

        val rpc = SolanaRpc(primaryUrl, secondaryUrl, rpcTransport)
        val tracker = LiveJupiterSettlementTracker(rpc)
        val execSig = Sig(Base58.encode(ByteArray(64) { 9 }))

        // 1. Pending before expiry (opened 1_700_000_100 + 45s = 1_700_000_145).
        val pending = assertIs<SettlementPending>(
            tracker.checkSettlement(snapshot, execSig, 318_000_000L, null, nowMs = 1_700_000_110_000L),
        )
        assertEquals(Address(requestPda), pending.request)
        assertEquals(1_700_000_145_000L, pending.expiresAt)

        // 2. Past expiry while still unexecuted -> RefundPending.
        val refundPending = assertIs<SettlementRefundPending>(
            tracker.checkSettlement(snapshot, execSig, 318_000_000L, null, nowMs = 1_700_000_150_000L),
        )
        assertEquals(Address(requestPda), refundPending.request)

        // 3. Endpoint disagreement returns retryable SETTLEMENT_ENDPOINT_MISMATCH.
        val tamperedReq = pendingReqBytes.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 1).toByte() }
        secondaryAccounts = primaryAccounts + (requestPda to rpcAccount(tamperedReq, JupiterRequests.PROGRAM))
        val mismatchFail = assertIs<SettlementFailed>(
            tracker.checkSettlement(snapshot, execSig, 318_000_000L, null, nowMs = 1_700_000_151_000L),
        )
        assertEquals("SETTLEMENT_ENDPOINT_MISMATCH", mismatchFail.code)
        assertTrue(mismatchFail.retryable)

        // 4. Request account closed and position increased by 130_000_000 raw USD with updated timestamp -> Filled.
        val filledPosBytes = encodeJupiterPosition(
            owner = vault0,
            custody = solCustody,
            collateralCustody = usdcCustody,
            side = Side.V_short,
            sizeUsdRaw = 130_000_000L,
            updatedAtSec = 1_700_000_120L,
        )
        primaryAccounts = mapOf(
            positionPda to rpcAccount(filledPosBytes, JupiterRequests.PROGRAM),
            LiveJupiterSettlementTracker.POOL to rpcAccount(poolBytes, JupiterRequests.PROGRAM),
        )
        secondaryAccounts = primaryAccounts
        assertIs<SettlementFilled>(
            tracker.checkSettlement(snapshot, execSig, 318_000_000L, null, nowMs = 1_700_000_152_000L),
        )

        // 5. Closed request with unchanged position against baseline -> Refunded.
        val execSig2 = Sig(Base58.encode(ByteArray(64) { 10 }))
        primaryAccounts = mapOf(
            positionPda to rpcAccount(initialPosBytes, JupiterRequests.PROGRAM),
            LiveJupiterSettlementTracker.POOL to rpcAccount(poolBytes, JupiterRequests.PROGRAM),
        )
        secondaryAccounts = primaryAccounts
        val baseline = tracker.captureBaseline(snapshot)
        assertIs<SettlementRefunded>(
            tracker.checkSettlement(snapshot, execSig2, 318_000_000L, baseline, nowMs = 1_700_000_160_000L),
        )
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private fun handleRpc(
        req: JsonObject,
        accounts: Map<String, JsonObject>,
        simErr: JsonElement,
        simUnits: Long,
        simLogs: List<String>,
    ): JsonObject {
        val method = req.getValue("method").jsonPrimitive.content
        val params = req.getValue("params").jsonArray
        return when (method) {
            "getMultipleAccounts" -> {
                val keys = params[0].jsonArray.map { it.jsonPrimitive.content }
                val values = JsonArray(keys.map { accounts[it] ?: JsonNull })
                rpcResult(req, contextual(values))
            }
            "getAccountInfo" -> {
                val key = params[0].jsonPrimitive.content
                rpcResult(req, contextual(accounts[key] ?: JsonNull))
            }
            "getLatestBlockhash" -> {
                val value = buildJsonObject {
                    put("blockhash", blockhash)
                    put("lastValidBlockHeight", 400_000_000L)
                }
                rpcResult(req, contextual(value))
            }
            "simulateTransaction" -> {
                val value = buildJsonObject {
                    put("err", simErr)
                    put("logs", JsonArray(simLogs.map(::JsonPrimitive)))
                    put("unitsConsumed", simUnits)
                }
                rpcResult(req, contextual(value))
            }
            "getSignatureStatuses" -> {
                val sigs = params[0].jsonArray.map { it.jsonPrimitive.content }
                val values = JsonArray(
                    sigs.map {
                        buildJsonObject {
                            put("slot", 318_000_020L)
                            put("confirmations", 10L)
                            put("err", JsonNull)
                            put("confirmationStatus", "confirmed")
                        }
                    },
                )
                rpcResult(req, contextual(values))
            }
            else -> rpcResult(req, contextual(JsonNull))
        }
    }

    private fun jupiterSnapshot(index: U64, action: DecodedActionPerpOpen): VerifiedProposalSnapshot {
        val pda = Address(SquadsPda.proposal(vectorMultisig.value, index.value).pubkey)
        val txPda = Address(SquadsPda.transaction(vectorMultisig.value, index.value).pubkey)
        val read = VerifiedRead(
            accounts = listOf(VerifiedReadAccountsItem(vectorMultisig, SignCrypto.sha256Hex(byteArrayOf(1)), 318_000_000L)),
            endpoints = listOf(primaryUrl, secondaryUrl),
            match = true,
        )
        val view = ProposalView(
            multisig = vectorMultisig,
            index = index,
            kind = ProposalViewKind.V_vault,
            status = ProposalStatus.V_executed,
            stale = false,
            statusAt = 1_700_000_000_000L,
            threshold = 2L,
            rejectCutoff = 1L,
            approved = listOf(vectorMember1, vectorMember2),
            rejected = emptyList(),
            cancelled = emptyList(),
            creator = vectorMember1,
            vaultIndex = 0L,
            actions = listOf(action),
            flags = emptyList(),
            read = read,
            pdas = ProposalViewPdas(transaction = txPda, proposal = pda),
        )
        return VerifiedProposalSnapshot(
            proposal = view,
            voters = listOf(vectorMember1, vectorMember2),
            executors = listOf(vectorMember1, vectorMember2),
            timeLockSec = 60L,
            slot = 318_000_000L,
            payload = byteArrayOf(1),
            transactionAccountBytes = byteArrayOf(1),
            chainNowMs = 1_700_000_100_000L,
            readAtLocalMs = 1_700_000_100_000L,
        )
    }

    private fun encodeJupiterPool(requestLifetimeSec: Long): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(LiveJupiterSettlementTracker.POOL_DISC)
        val name = "JLP".toByteArray(Charsets.UTF_8)
        out.write(leU32(name.size))
        out.write(name)
        out.write(leU32(0)) // custodies count = 0
        out.write(ByteArray(16 + 40 + 72 + 24)) // aumUsd, Limit, Fees, PoolApr
        out.write(leI64(requestLifetimeSec))
        return out.toByteArray()
    }

    private fun encodeJupiterPosition(
        owner: String,
        custody: String,
        collateralCustody: String,
        side: Side,
        sizeUsdRaw: Long,
        updatedAtSec: Long,
    ): ByteArray {
        val buf = ByteArray(210)
        LiveJupiterSettlementTracker.POSITION_DISC.copyInto(buf, 0)
        Base58.address(owner).copyInto(buf, 8)
        Base58.address(LiveJupiterSettlementTracker.POOL).copyInto(buf, 40)
        Base58.address(custody).copyInto(buf, 72)
        Base58.address(collateralCustody).copyInto(buf, 104)
        leI64(updatedAtSec).copyInto(buf, 144)
        buf[152] = if (side == Side.V_long) 1 else 2
        leU64(sizeUsdRaw).copyInto(buf, 161)
        return buf
    }

    private fun encodeJupiterRequest(
        owner: String,
        custody: String,
        position: String,
        openedAtSec: Long,
        sizeUsdDelta: Long,
        increase: Boolean,
        side: Side,
        executed: Boolean,
        counter: Long,
    ): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(LiveJupiterSettlementTracker.REQUEST_DISC)
        out.write(Base58.address(owner))
        out.write(Base58.address(LiveJupiterSettlementTracker.POOL))
        out.write(Base58.address(custody))
        out.write(Base58.address(position))
        out.write(ByteArray(32)) // mint
        out.write(leI64(openedAtSec))
        out.write(leI64(openedAtSec))
        out.write(leU64(sizeUsdDelta))
        out.write(leU64(26_000_000L)) // collateralDelta
        out.write(if (increase) 1 else 2) // requestChange
        out.write(0) // requestType = Market
        out.write(if (side == Side.V_long) 1 else 2) // side
        out.write(0) // priceSlippage = None
        out.write(0) // jupiterMinimumOut = None
        out.write(0) // preSwapAmount = None
        out.write(0) // triggerPrice = None
        out.write(0) // triggerAboveThreshold = None
        out.write(0) // entirePosition = None
        out.write(if (executed) 1 else 0)
        out.write(leU64(counter))
        out.write(255) // bump
        out.write(0) // referral = None
        return out.toByteArray()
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

    private fun rpcAccount(data: ByteArray, owner: String): JsonObject = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("executable", false)
        put("lamports", 1_000_000L)
        put("owner", owner)
        put("rentEpoch", 0L)
    }

    private fun contextual(value: JsonElement, slot: Long = 318_000_010L): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", value)
    }

    private fun rpcResult(req: JsonObject, result: JsonElement): JsonObject = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", req.getValue("id"))
        put("result", result)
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

    private fun leU32(v: Int): ByteArray = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array()
    private fun leU64(v: Long): ByteArray = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()
    private fun leI64(v: Long): ByteArray = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()
}
