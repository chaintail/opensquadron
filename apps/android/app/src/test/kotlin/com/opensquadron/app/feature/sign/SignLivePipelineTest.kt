package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletAccount
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTestData
import com.opensquadron.app.wallet.WalletTransport
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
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
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.DecodedActionConfig
import opensquadron.chaincore.model.DecodedActionPerpAccount
import opensquadron.chaincore.model.DecodedActionPerpAccountOp
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCollateral
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.RiskCode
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
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.create.MessageCodec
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
    private val liveMember2Pair = WalletTestData.keyPair(302)
    private val liveMember2 = Address(liveMember2Pair.address)
    private val vectorProposalPda = SquadsPda.proposal(vectorMultisig.value, vectorIndex.value).pubkey
    private val vectorTxPda = SquadsPda.transaction(vectorMultisig.value, vectorIndex.value).pubkey
    private val blockhash = Base58.encode(ByteArray(32) { (it + 5).toByte() })

    private val member2Account: WalletAccount by lazy {
        liveMember2Pair.account("Seed Vault")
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
        val oldMember2Bytes = Base58.address(vectorMember2.value)
        val newMember2Bytes = liveMember2Pair.publicKey
        val multisigBytes = replaceKeyBytes(vectorBytes("multisig_rent_some"), oldMember2Bytes, newMember2Bytes)
        val proposalActiveBytes = replaceKeyBytes(vectorBytes("proposal_active"), oldMember2Bytes, newMember2Bytes)
        val proposalApprovedBytes = replaceKeyBytes(vectorBytes("proposal_approved"), oldMember2Bytes, newMember2Bytes)
        val proposalExecutedBytes = replaceKeyBytes(vectorBytes("proposal_executed"), oldMember2Bytes, newMember2Bytes)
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

        val sentMessages = mutableSetOf<String>()
        primaryHandler = { req ->
            if (req.getValue("method").jsonPrimitive.content == "sendTransaction" &&
                sentMessages.add(req.getValue("params").jsonArray[0].jsonPrimitive.content)
            ) {
                // Model the network only when it receives a new transaction, never at signing.
                currentProposalBytes = if (currentProposalBytes.contentEquals(proposalActiveBytes)) {
                    proposalApprovedBytes
                } else {
                    proposalExecutedBytes
                }
            }
            handleRpc(req, buildAccounts(primaryClockSec), simErr, simUnits, simLogs)
        }
        secondaryHandler = { req ->
            handleRpc(req, buildAccounts(secondaryClockSec), simErr, simUnits, simLogs)
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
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
                            signTransactions = true,
                        )

                        override suspend fun signAndSend(release: Release): ByteArray =
                            error("approve and execute must use signTransactions, never signAndSend")

                        override suspend fun signTransactions(release: Release): ByteArray {
                            sent++
                            return liveMember2Pair.signTransaction(release.transaction(), slot = 0)
                        }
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
                pendingSubmissionStore = PendingSubmissionStore.inMemory(),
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

    @Test
    fun liveSignOnlyVerifiesSignatureBeforeSendAndBlocksBogusWalletResponse(): Unit = runBlocking {
        val oldMember2Bytes = Base58.address(vectorMember2.value)
        val newMember2Bytes = liveMember2Pair.publicKey
        val multisigBytes = replaceKeyBytes(vectorBytes("multisig_rent_some"), oldMember2Bytes, newMember2Bytes)
        val proposalActiveBytes = replaceKeyBytes(vectorBytes("proposal_active"), oldMember2Bytes, newMember2Bytes)
        val proposalApprovedBytes = replaceKeyBytes(vectorBytes("proposal_approved"), oldMember2Bytes, newMember2Bytes)
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")

        var currentProposalBytes = proposalActiveBytes
        val sentTxs = mutableListOf<String>()
        fun accounts() = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(currentProposalBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_100L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )
        primaryHandler = { req ->
            if (req.getValue("method").jsonPrimitive.content == "sendTransaction") {
                currentProposalBytes = proposalApprovedBytes
            }
            handleRpc(req, accounts(), JsonNull, 130_000L, emptyList(), sentTransactions = sentTxs)
        }
        secondaryHandler = { req -> handleRpc(req, accounts(), JsonNull, 130_000L, emptyList()) }

        var returnBogus = true
        val signOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok-sign-only", listOf(member2Account), null)
                    override suspend fun capabilities() = signOnlyCaps
                    override suspend fun signAndSend(release: Release): ByteArray = error("expected SignOnly route")
                    override suspend fun signTransactions(release: Release): ByteArray =
                        if (returnBogus) {
                            release.transaction().also { for (i in 1..64) it[i] = 1 }
                        } else {
                            liveMember2Pair.signTransaction(release.transaction(), slot = 0)
                        }
                }
                return channel.block()
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder = SignFlowStateHolder.live(
                scope = scope,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = transport,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok-sign-only", null, signOnlyCaps),
                ),
                pendingSubmissionStore = PendingSubmissionStore.inMemory(),
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
            )

            // 1. Bogus signature -> rejected before sendTransaction is ever called.
            holder.approve(vectorMultisig, vectorIndex)
            withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Ready } }
            holder.onHoldProgress(1.0f)
            val failed = withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Result } }
            val outcome = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(failed.phase).outcome)
            assertEquals("Not sent", outcome.headline)
            assertTrue(sentTxs.isEmpty())

            // 2. Valid signature -> verified locally, broadcast via sendTransaction, confirmed.
            returnBogus = false
            holder.retry()
            withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Ready } }
            holder.onHoldProgress(1.0f)
            val done = withTimeout(5_000L) { holder.state.first { it.phase is SignPhase.Result } }
            assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(done.phase).outcome)
            assertEquals(1, sentTxs.size)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun liveConfigProposalVerifiesSpendingLimitsAcrossEndpointsAndBlocksWhenBaselineUnverified(): Unit = runBlocking {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val proposalActiveBytes = vectorBytes("proposal_active")
        val limitCreateKey = Base58.encode(ByteArray(32) { 41 })
        val limitPda = Pda.findProgramAddress(
            listOf(
                "multisig".toByteArray(Charsets.UTF_8),
                Base58.address(vectorMultisig.value),
                "spending_limit".toByteArray(Charsets.UTF_8),
                Base58.address(limitCreateKey),
            ),
            SquadsAccounts.PROGRAM_ID,
        ).first
        val limitBytes = encodeSpendingLimit(
            multisig = vectorMultisig.value,
            createKey = limitCreateKey,
            vaultIndex = 0,
            mint = PercolatorDecoder.USDC_MINT,
            amount = 5_000_000L,
            period = 1, // per day
            members = listOf(vectorMember1.value),
        )
        val configTxBytes = encodeConfigTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember2.value,
            index = BigInteger(vectorIndex.value),
            actions = listOf(
                byteArrayOf(5) + Base58.address(limitPda), // RemoveSpendingLimit(L)
                byteArrayOf(1) + Base58.address(vectorMember1.value), // RemoveMember(K)
            ),
        )
        // Also test RemoveMember(K) BEFORE RemoveSpendingLimit(L) so K's retained limit is active at removal time.
        val configRemoveMemberFirstBytes = encodeConfigTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember2.value,
            index = BigInteger(vectorIndex.value),
            actions = listOf(
                byteArrayOf(1) + Base58.address(vectorMember1.value), // RemoveMember(K)
                byteArrayOf(5) + Base58.address(limitPda), // RemoveSpendingLimit(L)
            ),
        )
        val usdcMintBytes = ByteArray(82).also { it[44] = 6; it[45] = 1 }
        val limitAccount = rpcAccount(limitBytes, SquadsAccounts.PROGRAM_ID)
        val baseAccounts = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(proposalActiveBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(configRemoveMemberFirstBytes, SquadsAccounts.PROGRAM_ID),
            limitPda to limitAccount,
            PercolatorDecoder.USDC_MINT to rpcAccount(usdcMintBytes, Programs.TOKEN),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_100L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )
        val gpaRows = listOf(limitPda to limitAccount)

        // 1. Both endpoints agree on live spending limit L -> accurate retained-rights & removal decode.
        primaryHandler = { req -> handleRpc(req, baseAccounts, JsonNull, 130_000L, emptyList(), spendingLimitGpa = gpaRows) }
        secondaryHandler = { req -> handleRpc(req, baseAccounts, JsonNull, 130_000L, emptyList(), spendingLimitGpa = gpaRows) }
        val gateway = LiveSignChainGateway(primaryUrl, secondaryUrl, rpcTransport)
        val verified = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        val removeMemberAction = assertIs<DecodedActionConfig>(verified.proposal.actions[0])
        val removeLimitAction = assertIs<DecodedActionConfig>(verified.proposal.actions[1])
        assertTrue(removeMemberAction.after.contains("1 spending limit still names this key"))
        assertTrue(removeLimitAction.before.contains("5 USDC per day"))
        assertFalse(removeLimitAction.after.contains("No change:"))
        assertTrue(removeLimitAction.after.contains("$limitPda removed"))
        assertTrue(verified.proposal.flags.none { it.code == RiskCode.V_UNKNOWN_PROGRAM })

        // 2. Secondary omits L from getProgramAccounts -> EndpointMismatch hard stop.
        secondaryHandler = { req -> handleRpc(req, baseAccounts, JsonNull, 130_000L, emptyList(), spendingLimitGpa = emptyList()) }
        assertIs<SignReadResult.EndpointMismatch>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex))

        // 3. Secondary disables getProgramAccounts -> unknown effect (never "No change:") + hard block on Approve.
        val removeLimitOnlyAccounts = baseAccounts + (vectorTxPda to rpcAccount(configTxBytes, SquadsAccounts.PROGRAM_ID))
        primaryHandler = { req -> handleRpc(req, removeLimitOnlyAccounts, JsonNull, 130_000L, emptyList(), spendingLimitGpa = gpaRows) }
        secondaryHandler = { req -> handleRpc(req, removeLimitOnlyAccounts, JsonNull, 130_000L, emptyList(), failGpa = true) }
        val unverified = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        val unverifiedRemoveLimit = assertIs<DecodedActionConfig>(unverified.proposal.actions[0])
        assertFalse(unverifiedRemoveLimit.after.contains("No change:"))
        assertFalse(unverifiedRemoveLimit.after.contains("the action fails"))
        assertTrue(unverifiedRemoveLimit.after.contains("Unknown effect"))
        assertTrue(unverified.proposal.flags.any { it.code == RiskCode.V_UNKNOWN_PROGRAM })
        assertIs<SignBlock.IncompleteDecode>(SignRules.blockFor(SignFlowAction.Approve, unverified, vectorMember2, 1_700_000_100_000L))
    }

    @Test
    fun livePercolatorBilateralAndCloseRespectVaultPerspectivePortfolioOwnershipAndRentRecipient(): Unit = runBlocking {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val proposalActiveBytes = vectorBytes("proposal_active")
        val vault0 = SquadsPda.vault(vectorMultisig.value, 0).pubkey
        val ephemeral = SquadsPda.ephemeral(vectorTxPda, 0).pubkey
        val longPortfolio = Base58.encode(ByteArray(32) { 10 })
        val shortPortfolio = Base58.encode(ByteArray(32) { 11 })
        val btcMarket = "4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp"
        val thirdPartyRecipient = Base58.encode(ByteArray(32) { 21 })

        // AND-04: bilateral op-11 trade where ephemeral owns longPortfolio and vault0 owns shortPortfolio.
        val bilateralData = (byteArrayOf(11, 0) + leU64(1_000_000L) + leU64(50_000_000_000L)).map { it.toInt() and 0xff }
        val bilateralMsg = StoredMessage(
            numSigners = 2,
            numWritableSigners = 0,
            numWritableNonSigners = 4,
            accountKeys = listOf(ephemeral, vault0, PercolatorDecoder.DEX, btcMarket, longPortfolio, shortPortfolio, PercolatorDecoder.PROGRAM),
            instructions = listOf(
                StoredInstruction(programIdIndex = 6, accountIndexes = listOf(2, 3, 4, 0, 5, 1), data = bilateralData),
            ),
            addressTableLookups = emptyList(),
        )
        val bilateralTxBytes = encodeVaultTransaction(vectorMultisig.value, vectorMember1.value, BigInteger(vectorIndex.value), 0, bilateralMsg)
        val baseAccounts = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(proposalActiveBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(bilateralTxBytes, SquadsAccounts.PROGRAM_ID),
            longPortfolio to rpcAccount(encodePercolatorPortfolio(ephemeral), PercolatorDecoder.PROGRAM),
            shortPortfolio to rpcAccount(encodePercolatorPortfolio(vault0), PercolatorDecoder.PROGRAM),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_100L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )
        primaryHandler = { req -> handleRpc(req, baseAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, baseAccounts, JsonNull, 130_000L, emptyList()) }
        val gateway = LiveSignChainGateway(primaryUrl, secondaryUrl, rpcTransport)

        val shortSnap = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        val shortOpen = assertIs<DecodedActionPerpOpen>(shortSnap.proposal.actions.single())
        assertEquals(Side.V_short, shortOpen.side)
        assertEquals(Address(shortPortfolio), shortOpen.account)
        assertTrue(shortSnap.proposal.flags.isEmpty())

        // Mismatched on-chain portfolio ownership fails closed to unknown and hard-blocks Approve.
        val wrongOwnerAccounts = baseAccounts + (shortPortfolio to rpcAccount(encodePercolatorPortfolio(ephemeral), PercolatorDecoder.PROGRAM))
        primaryHandler = { req -> handleRpc(req, wrongOwnerAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, wrongOwnerAccounts, JsonNull, 130_000L, emptyList()) }
        val mismatchedSnap = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        assertIs<DecodedActionUnknown>(mismatchedSnap.proposal.actions.single())
        assertIs<SignBlock.IncompleteDecode>(SignRules.blockFor(SignFlowAction.Approve, mismatchedSnap, vectorMember2, 1_700_000_100_000L))

        // AND-05: CloseAccount to third-party rent recipient fails closed to unknown (preserving R) and hard-blocks Approve.
        val closeThirdPartyMsg = StoredMessage(
            numSigners = 1,
            numWritableSigners = 0,
            numWritableNonSigners = 2,
            accountKeys = listOf(vault0, shortPortfolio, thirdPartyRecipient, PercolatorDecoder.PROGRAM),
            instructions = listOf(
                StoredInstruction(programIdIndex = 3, accountIndexes = listOf(1, 0, 2), data = listOf(19)),
            ),
            addressTableLookups = emptyList(),
        )
        val closeThirdPartyTx = encodeVaultTransaction(vectorMultisig.value, vectorMember1.value, BigInteger(vectorIndex.value), 0, closeThirdPartyMsg)
        val closeThirdAccounts = baseAccounts + (vectorTxPda to rpcAccount(closeThirdPartyTx, SquadsAccounts.PROGRAM_ID))
        primaryHandler = { req -> handleRpc(req, closeThirdAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, closeThirdAccounts, JsonNull, 130_000L, emptyList()) }
        val closeThirdSnap = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        val unknownClose = assertIs<DecodedActionUnknown>(closeThirdSnap.proposal.actions.single())
        assertEquals(Address(thirdPartyRecipient), unknownClose.accounts[2].pubkey)
        assertIs<SignBlock.IncompleteDecode>(SignRules.blockFor(SignFlowAction.Approve, closeThirdSnap, vectorMember2, 1_700_000_100_000L))

        // CloseAccount returning rent to expected vault0 with verified portfolio decodes cleanly
        // (compiled StoredMessage merges vault0's signer + writable flags into one static key).
        val closeVaultMsg = StoredMessage(
            numSigners = 1,
            numWritableSigners = 1,
            numWritableNonSigners = 1,
            accountKeys = listOf(vault0, shortPortfolio, PercolatorDecoder.PROGRAM),
            instructions = listOf(
                StoredInstruction(programIdIndex = 2, accountIndexes = listOf(1, 0, 0), data = listOf(19)),
            ),
            addressTableLookups = emptyList(),
        )
        val closeVaultTx = encodeVaultTransaction(vectorMultisig.value, vectorMember1.value, BigInteger(vectorIndex.value), 0, closeVaultMsg)
        val closeVaultAccounts = baseAccounts + (vectorTxPda to rpcAccount(closeVaultTx, SquadsAccounts.PROGRAM_ID))
        primaryHandler = { req -> handleRpc(req, closeVaultAccounts, JsonNull, 130_000L, emptyList()) }
        secondaryHandler = { req -> handleRpc(req, closeVaultAccounts, JsonNull, 130_000L, emptyList()) }
        val closeVaultSnap = assertIs<SignReadResult.Success>(gateway.readVerifiedProposal(vectorMultisig, vectorIndex)).snapshot
        val okClose = assertIs<DecodedActionPerpAccount>(closeVaultSnap.proposal.actions.single())
        assertEquals(DecodedActionPerpAccountOp.V_close, okClose.op)
        assertEquals(Address(shortPortfolio), okClose.account)
        assertEquals(null, SignRules.blockFor(SignFlowAction.Approve, closeVaultSnap, vectorMember2, 1_700_000_100_000L))
    }

    @Test
    fun liveDualEndpointSignatureStatusBlockHeightExpiryAndProcessRestart(): Unit = runBlocking {
        val oldMember2Bytes = Base58.address(vectorMember2.value)
        val newMember2Bytes = liveMember2Pair.publicKey
        val multisigBytes = replaceKeyBytes(vectorBytes("multisig_rent_some"), oldMember2Bytes, newMember2Bytes)
        val proposalActiveBytes = replaceKeyBytes(vectorBytes("proposal_active"), oldMember2Bytes, newMember2Bytes)
        val proposalApprovedBytes = replaceKeyBytes(vectorBytes("proposal_approved"), oldMember2Bytes, newMember2Bytes)
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")

        var currentProposalBytes = proposalActiveBytes
        var failSendTransaction = true
        var primarySigStatus: () -> JsonElement = { JsonNull }
        var secondarySigStatus: () -> JsonElement = { JsonNull }
        var primaryBlockHeight = 295_000_010L
        var primarySlot = 318_000_010L
        var secondaryBlockHeight = 295_000_010L
        var secondarySlot = 318_000_010L

        fun epochInfo(blockHeight: Long, slot: Long): JsonObject = buildJsonObject {
            put("absoluteSlot", slot)
            put("blockHeight", blockHeight)
            put("epoch", 700L)
            put("slotIndex", 10_000L)
            put("slotsInEpoch", 432_000L)
        }

        fun confirmedStatus(
            err: JsonElement = JsonNull,
            slot: Long = 318_000_020L,
            status: String = "confirmed",
        ): JsonObject = buildJsonObject {
            put("slot", slot)
            put("confirmations", if (status == "finalized") JsonNull else JsonPrimitive(10L))
            put("err", err)
            put("confirmationStatus", status)
        }

        fun accounts() = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda to rpcAccount(currentProposalBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
            TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                clockBytes(318_000_010L, 700L, 1_700_000_100L),
                TwoEndpointChainClockReader.SYSVAR_OWNER,
            ),
        )

        primaryHandler = { req ->
            when (req.getValue("method").jsonPrimitive.content) {
                "sendTransaction" -> if (failSendTransaction) {
                    buildJsonObject {
                        put("jsonrpc", "2.0")
                        put("id", req.getValue("id"))
                        put("error", buildJsonObject {
                            put("code", -32005)
                            put("message", "Node overloaded")
                        })
                    }
                } else {
                    handleRpc(req, accounts(), JsonNull, 130_000L, emptyList())
                }
                "getSignatureStatuses" -> rpcResult(req, contextual(JsonArray(listOf(primarySigStatus()))))
                "getEpochInfo" -> rpcResult(req, epochInfo(primaryBlockHeight, primarySlot))
                "getBlockHeight" -> rpcResult(req, JsonPrimitive(primaryBlockHeight))
                else -> handleRpc(req, accounts(), JsonNull, 130_000L, emptyList())
            }
        }
        secondaryHandler = { req ->
            when (req.getValue("method").jsonPrimitive.content) {
                "sendTransaction" -> if (failSendTransaction) {
                    buildJsonObject {
                        put("jsonrpc", "2.0")
                        put("id", req.getValue("id"))
                        put("error", buildJsonObject {
                            put("code", -32005)
                            put("message", "Node overloaded")
                        })
                    }
                } else {
                    handleRpc(req, accounts(), JsonNull, 130_000L, emptyList())
                }
                "getSignatureStatuses" -> rpcResult(req, contextual(JsonArray(listOf(secondarySigStatus()))))
                "getEpochInfo" -> rpcResult(req, epochInfo(secondaryBlockHeight, secondarySlot))
                "getBlockHeight" -> rpcResult(req, JsonPrimitive(secondaryBlockHeight))
                else -> handleRpc(req, accounts(), JsonNull, 130_000L, emptyList())
            }
        }

        val gateway = LiveSignChainGateway(primaryUrl, secondaryUrl, rpcTransport, confirmPollIntervalMs = 10L)
        val probeSig = Sig(Base58.encode(ByteArray(64) { (it + 7).toByte() }))
        val lastValid = 295_000_160L

        // 1. Primary says confirmed, secondary says null -> Unknown (requires BOTH endpoints).
        primarySigStatus = { confirmedStatus() }
        secondarySigStatus = { JsonNull }
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 2. Endpoints disagree on error -> Unknown.
        secondarySigStatus = { confirmedStatus(err = Json.parseToJsonElement("\"AccountNotFound\"")) }
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 3. Both endpoints confirm on-chain error at same slot -> FailedOnChain.
        primarySigStatus = { confirmedStatus(err = Json.parseToJsonElement("\"AccountNotFound\"")) }
        assertIs<SignatureCheckResult.FailedOnChain>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 4. Both null; only primary past lastValidBlockHeight -> Unknown (straddling requires BOTH past expiry).
        primarySigStatus = { JsonNull }
        secondarySigStatus = { JsonNull }
        primaryBlockHeight = lastValid + 5L
        primarySlot = 318_000_165L
        secondaryBlockHeight = lastValid
        secondarySlot = 318_000_160L
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 5. Both null and BOTH plausibly past lastValidBlockHeight -> Expired.
        secondaryBlockHeight = lastValid + 2L
        secondarySlot = 318_000_162L
        assertIs<SignatureCheckResult.Expired>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 6. Race guard: null before getEpochInfo, then confirmed on both during post-height recheck -> Landed.
        var primaryChecks = 0
        var secondaryChecks = 0
        primarySigStatus = { if (primaryChecks++ == 0) JsonNull else confirmedStatus() }
        secondarySigStatus = { if (secondaryChecks++ == 0) JsonNull else confirmedStatus() }
        assertIs<SignatureCheckResult.Landed>(gateway.checkSignatureStatus(probeSig, lastValid))

        // 6b. AND-07 & AND-09 live MockWebServer checks:
        // - Same provider domain or processed commitment returns Unknown, never Expired.
        primarySigStatus = { JsonNull }
        secondarySigStatus = { JsonNull }
        val sameDomainGateway = LiveSignChainGateway(primaryUrl, "https://other.alpha.example/rpc", rpcTransport)
        assertIs<SignatureCheckResult.Unknown>(sameDomainGateway.checkSignatureStatus(probeSig, lastValid))
        assertFailsWith<IllegalArgumentException> {
            LiveSignChainGateway(primaryUrl, secondaryUrl, rpcTransport, commitment = "processed")
        }

        // - Asymmetric archive (finalized err) vs pruned (null): Unknown before expiry, StaleAsymmetric after expiry.
        val prunedSig = Sig(Base58.encode(ByteArray(64) { (it + 13).toByte() }))
        primarySigStatus = {
            confirmedStatus(err = Json.parseToJsonElement("\"AccountNotFound\""), status = "finalized")
        }
        secondarySigStatus = { JsonNull }
        primaryBlockHeight = lastValid - 10L
        primarySlot = 318_000_150L
        secondaryBlockHeight = lastValid - 8L
        secondarySlot = 318_000_152L
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(prunedSig, lastValid))

        // Non-finalized ("confirmed") + null stays Unknown even past expiry.
        primarySigStatus = { confirmedStatus(err = Json.parseToJsonElement("\"AccountNotFound\""), status = "confirmed") }
        primaryBlockHeight = lastValid + 20L
        primarySlot = 318_000_180L
        secondaryBlockHeight = lastValid + 22L
        secondarySlot = 318_000_182L
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(prunedSig, lastValid))

        // Finalized + null past agreed plausible expiry -> StaleAsymmetric.
        primarySigStatus = { confirmedStatus(err = Json.parseToJsonElement("\"AccountNotFound\""), status = "finalized") }
        val stale = assertIs<SignatureCheckResult.StaleAsymmetric>(gateway.checkSignatureStatus(prunedSig, lastValid))
        assertEquals(Commitment.V_finalized, stale.observedStatus.confirmationStatus)

        // 7. End-to-end SignFlowStateHolder.live: ambiguous send failure persists state across process restart
        // and blocks a second wallet session until both MockWebServers agree on signature status.
        primarySigStatus = { confirmedStatus() }
        secondarySigStatus = { JsonNull }
        primaryBlockHeight = 295_000_010L
        primarySlot = 318_000_010L
        secondaryBlockHeight = 295_000_010L
        secondarySlot = 318_000_010L
        val sharedKv = InMemoryLinkStore()
        val signOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        var wallet1Calls = 0
        val transport1 = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                wallet1Calls++
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok-1", listOf(member2Account), null)
                    override suspend fun capabilities() = signOnlyCaps
                    override suspend fun signAndSend(release: Release): ByteArray = error("must not call signAndSend")
                    override suspend fun signTransactions(release: Release): ByteArray =
                        liveMember2Pair.signTransaction(release.transaction(), slot = 0)
                }
                return channel.block()
            }
        }
        val scope1 = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val firstSig = try {
            val holder1 = SignFlowStateHolder.live(
                scope = scope1,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = transport1,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok-1", null, signOnlyCaps),
                ),
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
                pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
            )
            holder1.approve(vectorMultisig, vectorIndex)
            withTimeout(5_000L) { holder1.state.first { it.phase is SignPhase.Ready } }
            holder1.onHoldProgress(1.0f)
            val failed = withTimeout(5_000L) { holder1.state.first { it.phase is SignPhase.Result } }
            val outcome = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(failed.phase).outcome)
            assertTrue(outcome.unsettled)
            assertEquals(PendingSendOutcome.Unknown, outcome.pendingOutcome)
            assertEquals(1, wallet1Calls)
            val persisted = assertNotNull(
                PendingSubmissionStore.fromKeyValue(sharedKv)
                    .load(vectorMultisig, vectorIndex, SignFlowAction.Approve, Address(member2Account.address)),
            )
            assertEquals(295_000_160L, persisted.lastValidBlockHeight)
            outcome.signature!!
        } finally {
            scope1.cancel()
        }

        // Fresh process with same persistent store: secondary still null -> stays Unknown, zero wallet calls.
        var wallet2Calls = 0
        val transport2 = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                wallet2Calls++
                error("must not open second wallet session while pending signature is undecided")
            }
        }
        val scope2 = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder2 = SignFlowStateHolder.live(
                scope = scope2,
                primaryRpcEndpoint = primaryUrl,
                verificationRpcEndpoint = secondaryUrl,
                walletTransport = transport2,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(null, member2Account, "tok-1", null, signOnlyCaps),
                ),
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
                pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
            )
            holder2.approve(vectorMultisig, vectorIndex)
            val stillUnknown = withTimeout(5_000L) { holder2.state.first { it.phase is SignPhase.Result } }
            val unknownOut = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(stillUnknown.phase).outcome)
            assertTrue(unknownOut.unsettled)
            assertEquals(firstSig, unknownOut.signature)
            assertEquals(0, wallet2Calls)

            // Secondary catches up and agrees on confirmed -> reconciles to Confirmed with zero wallet calls.
            currentProposalBytes = proposalApprovedBytes
            secondarySigStatus = { confirmedStatus() }
            holder2.retry()
            val confirmed = withTimeout(5_000L) {
                holder2.state.first { (it.phase as? SignPhase.Result)?.outcome is SignResultOutcome.Confirmed }
            }
            val confirmedOut = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(confirmed.phase).outcome)
            assertEquals(firstSig, confirmedOut.signature)
            assertEquals("Approved", confirmedOut.resultWord)
            assertEquals(0, wallet2Calls)
        } finally {
            scope2.cancel()
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    @Test fun liveApprovalOfEachWebPairUsesOneReviewedSignature() = runBlocking<Unit> {
        for (kind in listOf("sol", "spl")) approveWebPayments(kind, "stable")
    }

    @Test fun differentSecondDestinationDuringAuthorizationOrAfterSigningNeverBroadcasts() = runBlocking<Unit> {
        for (drift in listOf("authorization", "signature")) approveWebPayments("sol", drift)
    }

    /** Two independent endpoint responses and a disposable signing member. No external RPC. */
    private suspend fun approveWebPayments(kind: String, drift: String) {
        val web = WebPayments(kind)
        val p = web.proposal
        val changed = p.copy(additional = opensquadron.chaincore.tx.create.AdditionalPayments(listOf(
            p.payments.last().copy(recipient = com.opensquadron.app.feature.send.otherPayee(9)),
        )))
        val index = leU64(p.index.toBigInteger())
        val id = Base58.address(p.multisig)
        val creator = Base58.address(p.creator)
        val signer = Base58.address(liveMember2.value)
        val proposal = SquadsPda.proposal(p.multisig, p.index)
        val tx = SquadsPda.transaction(p.multisig, p.index)
        val vault = SquadsPda.vault(p.multisig, p.vaultIndex)
        val accounts = web.sample.getValue("accounts").jsonArray.associate { row ->
            fun text(key: String) = row.jsonObject.getValue(key).jsonPrimitive.content
            val bytes = Base64.getDecoder().decode(text("dataB64"))
            if (text("address") == p.multisig) {
                // Advance this pre-creation fixture by one index and replace the second voter.
                check(bytes.size == 166 && bytes[94] == 0.toByte() && bytes[165] == 6.toByte())
                index.copyInto(bytes, 78)
                creator.copyInto(bytes, 100)
                signer.copyInto(bytes, 133)
            }
            text("address") to rpcAccount(bytes, text("owner"))
        }
        val owner = SquadsAccounts.PROGRAM_ID
        fun transaction(compact: ByteArray) = rpcAccount(accountDiscriminator("VaultTransaction") + id + creator + index +
            byteArrayOf(tx.bump.toByte(), p.vaultIndex.toByte(), vault.bump.toByte()) + leU32(0) +
            MessageCodec.storedBorsh(MessageCodec.decodeCompact(compact)), owner)
        fun ballot(approved: Boolean) = rpcAccount(accountDiscriminator("Proposal") + id + index +
            (if (approved) byteArrayOf(3) else byteArrayOf(1)) + leU64(1_700_000_002L) + proposal.bump.toByte() +
            (if (approved) leU32(2) + creator + signer else leU32(1) + creator) + leU32(0) + leU32(0), owner)
        val first = transaction(web.compact)
        val altered = transaction(changed.compactMessage())
        val drifted = java.util.concurrent.atomic.AtomicBoolean(false)
        val releases = java.util.concurrent.atomic.AtomicInteger()
        val sent = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        val rpc = RpcTransport { host, body ->
            check(host.toString() in setOf(primaryUrl, secondaryUrl))
            val req = Json.parseToJsonElement(body).jsonObject
            if (req.getValue("method").jsonPrimitive.content == "sendTransaction") {
                sent.add(req.getValue("params").jsonArray[0].jsonPrimitive.content)
            }
            val rows = accounts + mapOf(
                proposal.pubkey to ballot(sent.isNotEmpty()),
                tx.pubkey to if (drifted.get()) altered else first,
                TwoEndpointChainClockReader.CLOCK_SYSVAR to rpcAccount(
                    clockBytes(318_000_010L, 700L, 1_700_000_100L), TwoEndpointChainClockReader.SYSVAR_OWNER),
            )
            handleRpc(req, rows, JsonNull, 130_000L, emptyList()).toString()
        }
        val pairCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val wallet = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant {
                        if (drift == "authorization") drifted.set(true)
                        return WalletGrant("pair", listOf(member2Account), null)
                    }
                    override suspend fun capabilities() = pairCaps
                    override suspend fun signAndSend(release: Release): ByteArray = error("Sign only")
                    override suspend fun signTransactions(release: Release): ByteArray {
                        releases.incrementAndGet()
                        val bytes = liveMember2Pair.signTransaction(release.transaction(), slot = 0)
                        if (drift == "signature") drifted.set(true)
                        return bytes
                    }
                }
                return channel.block()
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder = SignFlowStateHolder.live(
                scope, primaryUrl, secondaryUrl, wallet,
                MemoryAuthorizationStore(Authorization(null, member2Account, "pair", null, pairCaps)),
                PendingSubmissionStore.inMemory(), rpcTransport = rpc, confirmPollIntervalMs = 20L,
            )
            holder.approve(Address(p.multisig), U64(p.index))
            val ready = withTimeout(10_000L) {
                holder.state.first { it.phase is SignPhase.Ready || it.phase is SignPhase.Blocked || it.phase is SignPhase.Result }
            }
            assertIs<SignPhase.Ready>(ready.phase)
            assertTrue(ready.hold.enabled)
            val summary = assertNotNull(ready.proposal)
            assertEquals(if (kind == "sol") "2.001000001\u00A0SOL" else "100.000001\u00A0USDC", summary.amountDisplay)
            assertEquals(p.destinations, summary.actions.mapNotNull {
                (it.action as? opensquadron.chaincore.model.DecodedActionTransfer)?.to?.value
            })
            holder.onHoldProgress(1f)
            val outcome = withTimeout(10_000L) {
                holder.state.first { it.phase is SignPhase.Result || it.phase is SignPhase.Blocked }
            }
            if (drift == "stable") {
                assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(outcome.phase).outcome)
                assertEquals(1, sent.size)
            } else {
                assertTrue(drifted.get())
                assertTrue(sent.isEmpty())
                assertFalse((outcome.phase as? SignPhase.Result)?.outcome is SignResultOutcome.Confirmed)
            }
            assertEquals(if (drift == "authorization") 0 else 1, releases.get())
        } finally {
            scope.cancel()
        }
    }

    private fun handleRpc(
        req: JsonObject,
        accounts: Map<String, JsonObject>,
        simErr: JsonElement,
        simUnits: Long,
        simLogs: List<String>,
        spendingLimitGpa: List<Pair<String, JsonObject>> = emptyList(),
        failGpa: Boolean = false,
        sentTransactions: MutableList<String>? = null,
    ): JsonObject {
        val method = req.getValue("method").jsonPrimitive.content
        val params = req.getValue("params").jsonArray
        return when (method) {
            "getGenesisHash" -> rpcResult(req, JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
            "getMultipleAccounts" -> {
                val keys = params[0].jsonArray.map { it.jsonPrimitive.content }
                val values = JsonArray(keys.map { accounts[it] ?: JsonNull })
                // A settled transaction requires both mock providers to catch up to its slot.
                val minimum = params.getOrNull(1)?.jsonObject?.get("minContextSlot")?.jsonPrimitive?.content?.toLongOrNull()
                rpcResult(req, contextual(values, maxOf(318_000_010L, minimum ?: 0L)))
            }
            "getAccountInfo" -> {
                val key = params[0].jsonPrimitive.content
                rpcResult(req, contextual(accounts[key] ?: JsonNull))
            }
            "getProgramAccounts" -> {
                if (failGpa) {
                    buildJsonObject {
                        put("jsonrpc", "2.0")
                        put("id", req.getValue("id"))
                        put("error", buildJsonObject {
                            put("code", -32601)
                            put("message", "Method disabled")
                        })
                    }
                } else {
                    val entries = JsonArray(
                        spendingLimitGpa.map { (pubkey, account) ->
                            buildJsonObject {
                                put("pubkey", pubkey)
                                put("account", account)
                            }
                        },
                    )
                    rpcResult(req, contextual(entries))
                }
            }
            "sendTransaction" -> {
                val txB64 = params[0].jsonPrimitive.content
                sentTransactions?.add(txB64)
                val parsed = TransactionWire.parse(Base64.getDecoder().decode(txB64))
                    ?: error("Invalid signed tx sent to RPC")
                rpcResult(req, JsonPrimitive(Base58.encode(parsed.signatures[0])))
            }
            "getEpochInfo" -> {
                val value = buildJsonObject {
                    put("absoluteSlot", 318_000_010L)
                    put("blockHeight", 295_000_010L)
                    put("epoch", 700L)
                    put("slotIndex", 10_000L)
                    put("slotsInEpoch", 432_000L)
                }
                rpcResult(req, value)
            }
            "getLatestBlockhash" -> {
                val value = buildJsonObject {
                    put("blockhash", blockhash)
                    put("lastValidBlockHeight", 295_000_160L)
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

    private fun accountDiscriminator(name: String): ByteArray =
        MessageDigest.getInstance("SHA-256").digest("account:$name".toByteArray(Charsets.UTF_8)).copyOf(8)

    private fun encodeSpendingLimit(
        multisig: String,
        createKey: String,
        vaultIndex: Int,
        mint: String,
        amount: Long,
        period: Int,
        members: List<String>,
        destinations: List<String> = emptyList(),
    ): ByteArray = ByteArrayOutputStream().apply {
        write(accountDiscriminator("SpendingLimit"))
        write(Base58.address(multisig))
        write(Base58.address(createKey))
        write(vaultIndex)
        write(Base58.address(mint))
        write(leU64(amount))
        write(period)
        write(leU64(amount))
        write(leI64(1_700_000_000L))
        write(255)
        write(leU32(members.size))
        members.forEach { write(Base58.address(it)) }
        write(leU32(destinations.size))
        destinations.forEach { write(Base58.address(it)) }
    }.toByteArray()

    private fun encodeConfigTransaction(
        multisig: String,
        creator: String,
        index: BigInteger,
        actions: List<ByteArray>,
    ): ByteArray = ByteArrayOutputStream().apply {
        write(accountDiscriminator("ConfigTransaction"))
        write(Base58.address(multisig))
        write(Base58.address(creator))
        write(leU64(index))
        write(255)
        write(leU32(actions.size))
        actions.forEach { write(it) }
    }.toByteArray()

    private fun encodeVaultTransaction(
        multisig: String,
        creator: String,
        index: BigInteger,
        vaultIndex: Int,
        message: StoredMessage,
    ): ByteArray = ByteArrayOutputStream().apply {
        write(accountDiscriminator("VaultTransaction"))
        write(Base58.address(multisig))
        write(Base58.address(creator))
        write(leU64(index))
        write(255)
        write(vaultIndex)
        write(255)
        write(leU32(0))
        write(MessageCodec.storedBorsh(message))
    }.toByteArray()

    private fun encodePercolatorPortfolio(owner: String): ByteArray = ByteArray(PercolatorDecoder.PORTFOLIO_DATA_SIZE).also { buf ->
        ByteBuffer.wrap(buf, 0, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(PercolatorDecoder.PORTFOLIO_MAGIC.toInt())
        Base58.address(PercolatorDecoder.DEX).copyInto(buf, 24)
        Base58.address(owner).copyInto(buf, 56)
    }

    private fun leU64(value: BigInteger): ByteArray {
        val raw = value.toByteArray()
        val out = ByteArray(8)
        for (i in 0 until 8) {
            val idx = raw.size - 1 - i
            out[i] = if (idx >= 0) raw[idx] else 0
        }
        return out
    }

    private fun leU32(v: Int): ByteArray = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array()
    private fun leU64(v: Long): ByteArray = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()
    private fun leI64(v: Long): ByteArray = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()
}
