package com.opensquadron.app.feature.sign

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import com.opensquadron.app.feature.links.PreferencesLinkStore
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTestData
import com.opensquadron.app.wallet.WalletTransport
import java.util.Base64
import kotlin.reflect.full.declaredMemberFunctions
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckScope
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.model.VerifiedReadAccountsItem
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Negative regressions for QA-03b Third pass findings AND-07 through AND-11.
 * Every test here fails against commit 17209ed before Fix round 3 and passes after it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Qa03bPass3RegressionTest {

    private val primaryUrl = "https://rpc.alpha.example/rpc"
    private val secondaryUrl = "https://rpc.beta.test/rpc"
    private val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val index = U64("1")
    private val blockhash = Base58.encode(ByteArray(32) { (it + 31).toByte() })

    private fun epochInfoJson(blockHeight: Long, slot: Long, epoch: Long = 700L): JsonObject = buildJsonObject {
        put("absoluteSlot", slot)
        put("blockHeight", blockHeight)
        put("epoch", epoch)
        put("slotIndex", 10_000L)
        put("slotsInEpoch", 432_000L)
        put("transactionCount", 1_000_000_000L)
    }

    private fun rpcOk(id: JsonElement, result: JsonElement): String = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", id)
        put("result", result)
    }.toString()

    private fun contextual(value: JsonElement, slot: Long = 318_000_010L): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", value)
    }

    private fun proposalSnapshot(
        voters: List<Address>,
        executors: List<Address>,
        status: ProposalStatus = ProposalStatus.V_active,
        threshold: Long = 2L,
        approved: List<Address> = emptyList(),
        slot: Long = 318_000_010L,
    ): VerifiedProposalSnapshot {
        val proposalPda = Address(SquadsPda.proposal(multisig.value, index.value).pubkey)
        val txPda = Address(SquadsPda.transaction(multisig.value, index.value).pubkey)
        return VerifiedProposalSnapshot(
            proposal = ProposalView(
                multisig = multisig,
                index = index,
                kind = ProposalViewKind.V_vault,
                status = status,
                stale = false,
                statusAt = 1_700_000_000_000L,
                threshold = threshold,
                rejectCutoff = 1L,
                approved = approved,
                rejected = emptyList(),
                cancelled = emptyList(),
                creator = voters.first(),
                vaultIndex = 0L,
                actions = listOf(opensquadron.chaincore.model.DecodedActionMemo(detail = "Persistence test")),
                flags = emptyList(),
                read = VerifiedRead(
                    listOf(multisig, txPda, proposalPda).map {
                        VerifiedReadAccountsItem(it, SignCrypto.sha256Hex(byteArrayOf(1, 2, 3)), slot)
                    },
                    listOf(primaryUrl, secondaryUrl), true,
                ),
                pdas = ProposalViewPdas(txPda, proposalPda),
            ),
            voters = voters,
            executors = executors,
            timeLockSec = 0L,
            slot = slot,
            payload = byteArrayOf(1, 2, 3),
            transactionAccountBytes = byteArrayOf(1, 2, 3),
            chainNowMs = 1_700_000_010_000L,
            readAtLocalMs = 1_700_000_010_000L,
        )
    }

    private fun preparedVoteFor(signer: Address, lastValidBlockHeight: Long = 295_000_150L): Pair<ByteArray, PreparedTx> {
        val unsigned = VoteBuilder.transaction(multisig.value, index.value, signer.value, "approve", blockhash)
        val prepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
            purpose = PreparedTxPurpose.V_proposal_vote,
            multisig = multisig,
            transactionIndex = index,
            feePayer = signer,
            requiredSigners = listOf(signer),
            squadsInstructions = listOf("proposal_approve"),
            preludePrograms = emptyList(),
            computeUnitLimit = 50_000L,
            heapBytes = null,
            lastValidBlockHeight = lastValidBlockHeight,
        )
        return unsigned.wire to prepared
    }

    @Test
    fun and07BlockHeightExpiryRequiresAgreedPlausibleEpochInfoAndVerifiedLastValidBlockHeight() = runTest {
        val sig = Sig(Base58.encode(ByteArray(64) { (it + 11).toByte() }))
        val lastValid = 295_000_150L
        var primaryEpoch = epochInfoJson(blockHeight = 318_000_010L, slot = 318_000_010L)
        var secondaryEpoch = epochInfoJson(blockHeight = 318_000_010L, slot = 318_000_010L)
        var primaryBlockHeight = 318_000_010L
        var secondaryBlockHeight = 318_000_010L
        var primaryLastValid = 0L

        val transport = RpcTransport { uri, body ->
            val req = ContractJson.codec.parseToJsonElement(body).jsonObject
            val id = req.getValue("id")
            val method = req.getValue("method").jsonPrimitive.content
            val isPrimary = uri.host == "rpc.alpha.example"
            when (method) {
                "getGenesisHash" -> rpcOk(id, JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
                "getSignatureStatuses" -> rpcOk(id, contextual(JsonArray(listOf(JsonNull))))
                "getEpochInfo" -> rpcOk(id, if (isPrimary) primaryEpoch else secondaryEpoch)
                "getBlockHeight" -> rpcOk(id, JsonPrimitive(if (isPrimary) primaryBlockHeight else secondaryBlockHeight))
                "getLatestBlockhash" -> rpcOk(
                    id,
                    contextual(
                        buildJsonObject {
                            put("blockhash", blockhash)
                            put("lastValidBlockHeight", primaryLastValid)
                        },
                    ),
                )
                else -> error("Unexpected RPC method $method")
            }
        }

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            ioDispatcher = kotlinx.coroutines.Dispatchers.Unconfined,
        )

        // 1. Both endpoints suffer blockHeight == slot (318_000_010 > 295_000_150) -> MUST be Unknown, never Expired.
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(sig, lastValid))

        // 2. 23M-block disagreement (one returns slot-scale height, other honest past expiry) -> MUST be Unknown.
        primaryEpoch = epochInfoJson(blockHeight = 318_000_151L, slot = 318_000_200L)
        secondaryEpoch = epochInfoJson(blockHeight = 295_000_151L, slot = 318_000_151L)
        primaryBlockHeight = 318_000_151L
        secondaryBlockHeight = 295_000_151L
        assertIs<SignatureCheckResult.Unknown>(gateway.checkSignatureStatus(sig, lastValid))

        // 3. Single-endpoint lastValidBlockHeight from getLatestBlockhash: deflated (0) and inflated (slot + 150)
        // must both be rejected against the two-endpoint verified block height.
        val member = Address(WalletTestData.keyPair(301).address)
        val snap = proposalSnapshot(voters = listOf(member), executors = listOf(member), threshold = 1L)
        primaryEpoch = epochInfoJson(blockHeight = 295_000_010L, slot = 318_000_010L)
        secondaryEpoch = epochInfoJson(blockHeight = 295_000_012L, slot = 318_000_012L)
        primaryLastValid = 0L
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))

        primaryLastValid = 318_000_150L
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))
    }

    @Test
    fun and08PendingSubmissionIsScopedBySignerAndDoesNotBlockOrMisattributeAnotherMember() = runTest {
        val memberAPair = WalletTestData.keyPair(311)
        val memberBPair = WalletTestData.keyPair(312)
        val memberA = Address(memberAPair.address)
        val memberB = Address(memberBPair.address)
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val sharedStore = PendingSubmissionStore.inMemory()

        var approvedMembers: List<Address> = emptyList()
        var sigACheck: SignatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        val (wireA, preparedA) = preparedVoteFor(memberA)
        val (wireB, preparedB) = preparedVoteFor(memberB)

        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult =
                SignReadResult.Success(
                    proposalSnapshot(
                        voters = listOf(memberA, memberB),
                        executors = listOf(memberA, memberB),
                        threshold = 2L,
                        approved = approvedMembers,
                    ),
                )

            override suspend fun prepareTransaction(
                action: SignFlowAction,
                snapshot: VerifiedProposalSnapshot,
                member: Address,
            ): BuildTransactionResult = BuildTransactionResult.Prepared(
                if (member == memberA) preparedA else preparedB,
            )

            override suspend fun sendSignedTransaction(signedTransaction: ByteArray): SendResult =
                SendResult.Failure("timeout after write")

            override suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long): SignatureCheckResult =
                sigACheck

            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult =
                ConfirmResult.TimedOut
        }

        fun makeHolder(
            activePair: com.opensquadron.app.wallet.TestKeyPair?,
            onWalletCall: () -> Unit = {},
        ): SignFlowStateHolder {
            val auth = activePair?.let {
                Authorization(null, it.account("Member"), "tok", null, caps)
            }
            val transport = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                    onWalletCall()
                    val pair = requireNotNull(activePair)
                    val channel = object : WalletChannel {
                        override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                            WalletGrant("tok", listOf(pair.account("Member")), null)
                        override suspend fun capabilities() = caps
                        override suspend fun signAndSend(release: Release): ByteArray = error("unused")
                        override suspend fun signTransactions(release: Release): ByteArray =
                            pair.signTransaction(release.transaction(), slot = 0)
                    }
                    return channel.block()
                }
            }
            val verifier = com.opensquadron.app.wallet.TransactionVerifier { tx, _, _ ->
                VerifierVerdict.Pass(if (tx.feePayer == memberA) wireA else wireB)
            }
            val bridge = WalletBridge(transport, verifier, MemoryAuthorizationStore(auth))
            return SignFlowStateHolder.create(
                scope = this,
                walletBridge = bridge,
                gateway = gateway,
                verifier = verifier,
                pendingSubmissionStore = sharedStore,
                nowMsProvider = { 1_700_000_010_000L },
            )
        }

        // Member A signs Approve and broadcast times out -> pending persisted for Member A.
        val holderA = makeHolder(memberAPair)
        holderA.approve(multisig, index)
        advanceUntilIdle()
        holderA.onHoldProgress(1.0f)
        advanceUntilIdle()
        val failedA = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holderA.state.value.phase).outcome)
        assertTrue(failedA.unsettled)
        val sigA = assertNotNull(failedA.signature)

        // 1. Wallet switches to Member B while sigA is Unknown -> Member B is NOT blocked; reaches Ready.
        val holderB = makeHolder(memberBPair)
        holderB.approve(multisig, index)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holderB.state.value.phase)

        // 2. Once sigA lands on chain (1/2 quorum), Member B MUST NOT see Confirmed for Member A's approval.
        approvedMembers = listOf(memberA)
        sigACheck = SignatureCheckResult.Landed(SignatureStatus(sigA, 318_000_020L, Commitment.V_confirmed, null))
        holderB.approve(multisig, index)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holderB.state.value.phase)

        // 3. Disconnected user MUST see SignBlock.NotConnected, never reconciling Member A's pending record.
        val disconnectedHolder = makeHolder(null)
        disconnectedHolder.approve(multisig, index)
        advanceUntilIdle()
        val blocked = assertIs<SignPhase.Blocked>(disconnectedHolder.state.value.phase)
        assertEquals(SignBlock.NotConnected, blocked.block)

        // 4. Switching back to Member A still reconciles Member A's own pending record with zero wallet sessions.
        var memberARetryWalletCalls = 0
        val holderA2 = makeHolder(memberAPair) { memberARetryWalletCalls++ }
        holderA2.approve(multisig, index)
        advanceUntilIdle()
        val confirmedA = assertIs<SignResultOutcome.Confirmed>(
            assertIs<SignPhase.Result>(holderA2.state.value.phase).outcome,
        )
        assertEquals(sigA, confirmedA.signature)
        assertEquals(0, memberARetryWalletCalls)
    }

    @Test
    fun and09AsymmetricHistoryPruningPastExpirySettlesViaVerifiedProposalInsteadOfLockingForever() = runTest {
        val memberPair = WalletTestData.keyPair(321)
        val member = Address(memberPair.address)
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val lastValid = 295_000_150L
        val sig1 = Sig(Base58.encode(ByteArray(64) { (it + 21).toByte() }))
        val pendingStore = PendingSubmissionStore.inMemory()
        pendingStore.save(
            PendingSubmission(
                multisig = multisig,
                index = index,
                action = SignFlowAction.Execute,
                signer = member,
                signature = sig1,
                lastValidBlockHeight = lastValid,
                recordedAtMs = 1_700_000_000_000L,
            ),
        )

        // Primary (archive) still reports finalized InstructionError; secondary (pruned) returns null.
        // Both endpoints agree via getEpochInfo that blockHeight (295_000_500) >> lastValid (295_000_150).
        val rpcTransport = RpcTransport { uri, body ->
            val req = ContractJson.codec.parseToJsonElement(body).jsonObject
            val id = req.getValue("id")
            val method = req.getValue("method").jsonPrimitive.content
            val isPrimary = uri.host == "rpc.alpha.example"
            when (method) {
                "getGenesisHash" -> rpcOk(id, JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
                "getSignatureStatuses" -> {
                    val status: JsonElement = if (isPrimary) {
                        buildJsonObject {
                            put("slot", 318_000_020L)
                            put("confirmations", JsonNull)
                            put("err", ContractJson.codec.parseToJsonElement("""{"InstructionError":[0,{"Custom":6001}]}"""))
                            put("confirmationStatus", "finalized")
                        }
                    } else {
                        JsonNull
                    }
                    rpcOk(id, contextual(JsonArray(listOf(status)), slot = 318_000_500L))
                }
                "getEpochInfo" -> rpcOk(id, epochInfoJson(blockHeight = 295_000_500L, slot = 318_000_500L))
                "getBlockHeight" -> rpcOk(id, JsonPrimitive(295_000_500L))
                else -> error("Unexpected RPC method $method")
            }
        }
        val liveGateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = rpcTransport,
            ioDispatcher = kotlinx.coroutines.Dispatchers.Unconfined,
        )

        val (wire, prepared) = preparedVoteFor(member, lastValidBlockHeight = 295_000_650L)
        var approvedSlot = 318_000_010L
        fun approvedSnapshot() = proposalSnapshot(
            voters = listOf(member),
            executors = listOf(member),
            status = ProposalStatus.V_approved,
            threshold = 1L,
            approved = listOf(member),
            slot = approvedSlot,
        )
        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult =
                SignReadResult.Success(approvedSnapshot())

            override suspend fun prepareTransaction(
                action: SignFlowAction,
                snapshot: VerifiedProposalSnapshot,
                member: Address,
            ): BuildTransactionResult = BuildTransactionResult.Prepared(
                prepared,
                executeCheck = SimulationCheck(
                    scope = SimulationCheckScope.V_execute,
                    verdict = SimulationCheckVerdict.V_confirmed,
                    unitsConsumed = 100_000L,
                    diffs = emptyList(),
                ),
            )

            override suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long): SignatureCheckResult =
                liveGateway.checkSignatureStatus(signature, lastValidBlockHeight)

            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult =
                liveGateway.confirmSignature(signature, lastValidBlockHeight)
        }

        val verifier = com.opensquadron.app.wallet.TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(wire) }
        val bridge = WalletBridge(
            transport = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T =
                    error("wallet must not open during reconciliation")
            },
            verifier = verifier,
            store = MemoryAuthorizationStore(Authorization(null, memberPair.account("Member"), "tok", null, caps)),
        )
        val holder = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridge,
            gateway = gateway,
            verifier = verifier,
            pendingSubmissionStore = pendingStore,
            nowMsProvider = { 1_700_000_100_000L },
        )

        holder.execute(multisig, index)
        advanceUntilIdle()
        // A receipt from slot 10 predates the archived signature at slot 20. Keep it pending.
        val stale = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertTrue(stale.unsettled)
        assertNotNull(pendingStore.load(multisig, index, SignFlowAction.Execute, member))
        // Only a complete paired receipt at the current slot settles the pruned history.
        approvedSlot = 318_000_500L
        holder.retry()
        advanceUntilIdle()
        val outcome = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertFalse(outcome.unsettled)
        assertEquals(PendingSendOutcome.FailedOnChain, outcome.pendingOutcome)

        // Retrying now succeeds in preparing Ready instead of being bricked forever.
        holder.retry()
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
    }

    @Test
    fun and10LiveRequiresPendingStoreRejectsAsyncPreferencesLinkStoreAndAbortsOnCommitFailure() = runTest {
        // 1. SignFlowStateHolder.live must require pendingSubmissionStore (no ephemeral in-memory default).
        val liveFn = SignFlowStateHolder.Companion::class.declaredMemberFunctions.single { it.name == "live" }
        val storeParam = assertNotNull(liveFn.parameters.firstOrNull { it.name == "pendingSubmissionStore" })
        assertFalse(storeParam.isOptional, "SignFlowStateHolder.live must not default pendingSubmissionStore to inMemory()")

        // 2. PendingSubmissionStore.fromKeyValue must reject async PreferencesLinkStore.
        val appContext = RuntimeEnvironment.getApplication()
        val asyncLinkStore = PreferencesLinkStore(appContext, fileName = "and10.async.reject.test")
        assertFailsWith<IllegalArgumentException> {
            PendingSubmissionStore.fromKeyValue(asyncLinkStore)
        }

        // 3. PreferencesPendingSubmissionStore.writeAll must check editor.commit() and abort BEFORE broadcast.
        val failingPrefs = FailingCommitSharedPreferences(
            appContext.getSharedPreferences("and10.commit.fail.test", Context.MODE_PRIVATE),
        )
        val failingContext = object : ContextWrapper(appContext) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = failingPrefs
        }
        val failingStore = PendingSubmissionStore.preferences(failingContext, "and10.commit.fail.test")

        val signerPair = WalletTestData.keyPair(331)
        val signer = Address(signerPair.address)
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val (wire, prepared) = preparedVoteFor(signer)
        var sendCalls = 0
        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64) = SignReadResult.Success(
                proposalSnapshot(voters = listOf(signer), executors = listOf(signer), threshold = 1L),
            )
            override suspend fun prepareTransaction(
                action: SignFlowAction,
                snapshot: VerifiedProposalSnapshot,
                member: Address,
            ) = BuildTransactionResult.Prepared(prepared)
            override suspend fun sendSignedTransaction(signedTransaction: ByteArray): SendResult {
                sendCalls++
                error("must not broadcast when pending submission persistence commit() returns false")
            }
            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long) = ConfirmResult.TimedOut
        }
        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok", listOf(signerPair.account("Signer")), null)
                    override suspend fun capabilities() = caps
                    override suspend fun signAndSend(release: Release): ByteArray = error("unused")
                    override suspend fun signTransactions(release: Release): ByteArray =
                        signerPair.signTransaction(release.transaction(), slot = 0)
                }
                return channel.block()
            }
        }
        val verifier = com.opensquadron.app.wallet.TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(wire) }
        val bridge = WalletBridge(
            transport = transport,
            verifier = verifier,
            store = MemoryAuthorizationStore(Authorization(null, signerPair.account("Signer"), "tok", null, caps)),
        )
        val holder = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridge,
            gateway = gateway,
            verifier = verifier,
            pendingSubmissionStore = failingStore,
            nowMsProvider = { 1_700_000_010_000L },
        )

        holder.approve(multisig, index)
        advanceUntilIdle()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()

        assertEquals(0, sendCalls, "sendSignedTransaction must not be called if commit() failed")
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals("Not sent", failed.headline)
        assertFalse(failed.unsettled)
    }

    @Test
    fun and11WalletBridgeEnforcesSignOnlyDefaultAndClampsApproveExecuteAndApproveAndExecute() = runTest {
        val signerPair = WalletTestData.keyPair(341)
        val signer = signerPair.account("Signer")
        val tx = WalletTestData.buildWireTx(signer.publicKey, TxVersion.V0)
        val prepared = WalletTestData.preparedTx(tx, signer)
        val noSignOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), signTransactions = false, signAndSend = true)

        var signAndSendCalls = 0
        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok", listOf(signer), null)
                    override suspend fun capabilities() = noSignOnlyCaps
                    override suspend fun signAndSend(release: Release): ByteArray {
                        signAndSendCalls++
                        return signerPair.signTxMessage(release.transaction())
                    }
                    override suspend fun signTransactions(release: Release): ByteArray =
                        error("must not call signTransactions when wallet reports signTransactions=false")
                }
                return channel.block()
            }
        }
        val bridge = WalletBridge(
            transport = transport,
            verifier = { _, _, _ -> VerifierVerdict.Pass(tx) },
            store = MemoryAuthorizationStore(Authorization(null, signer, "tok", null, noSignOnlyCaps)),
        )

        for (action in listOf(SignAction.V_approve, SignAction.V_execute, SignAction.V_approveAndExecute)) {
            val intent = WalletTestData.signIntent(action = action)
            val defaultOut = assertIs<SignOutcome.Unsupported>(bridge.sign(prepared, intent))
            assertTrue(defaultOut.signOnlyUnavailable)
            val forcedSendOut = assertIs<SignOutcome.Unsupported>(bridge.sign(prepared, intent, SignRoute.SignAndSend))
            assertTrue(forcedSendOut.signOnlyUnavailable)
            val preferOut = assertIs<SignOutcome.Unsupported>(bridge.sign(prepared, intent, SignRoute.PreferSignOnly))
            assertTrue(preferOut.signOnlyUnavailable)
        }
        assertEquals(0, signAndSendCalls, "WalletBridge.sign must never invoke signAndSend for approve/execute/approveAndExecute")
    }

    private class FailingCommitSharedPreferences(
        private val delegate: SharedPreferences,
    ) : SharedPreferences by delegate {
        override fun edit(): SharedPreferences.Editor {
            val real = delegate.edit()
            return object : SharedPreferences.Editor by real {
                override fun commit(): Boolean = false
            }
        }
    }
}
