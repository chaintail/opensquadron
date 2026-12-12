package com.opensquadron.app.feature.sign

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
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
import kotlin.reflect.full.memberProperties
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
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
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckScope
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead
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
 * Negative regressions for QA-03b Final pass (round 3) Low findings AND-07 (residual), AND-12,
 * and AND-13. Every test here fails against commit b94a934 before Fix round 4 and passes after it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Qa03bPass4RegressionTest {

    private val primaryUrl = "https://rpc.alpha.example/rpc"
    private val secondaryUrl = "https://rpc.beta.test/rpc"
    private val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val index = U64("1")
    private val index2 = U64("2")
    private val blockhashA = Base58.encode(ByteArray(32) { (it + 41).toByte() })
    private val blockhashB = Base58.encode(ByteArray(32) { (it + 73).toByte() })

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
        proposalIndex: U64 = index,
        voters: List<Address>,
        executors: List<Address>,
        status: ProposalStatus = ProposalStatus.V_active,
        threshold: Long = 2L,
        approved: List<Address> = emptyList(),
    ): VerifiedProposalSnapshot {
        val proposalPda = Address(SquadsPda.proposal(multisig.value, proposalIndex.value).pubkey)
        val txPda = Address(SquadsPda.transaction(multisig.value, proposalIndex.value).pubkey)
        return VerifiedProposalSnapshot(
            proposal = ProposalView(
                multisig = multisig,
                index = proposalIndex,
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
                read = VerifiedRead(emptyList(), listOf(primaryUrl, secondaryUrl), true),
                pdas = ProposalViewPdas(txPda, proposalPda),
            ),
            voters = voters,
            executors = executors,
            timeLockSec = 0L,
            slot = 318_000_010L,
            payload = byteArrayOf(1, 2, 3),
            transactionAccountBytes = byteArrayOf(1, 2, 3),
            chainNowMs = 1_700_000_010_000L,
            readAtLocalMs = 1_700_000_010_000L,
        )
    }

    private fun preparedVoteFor(
        signer: Address,
        action: SignFlowAction = SignFlowAction.Approve,
        proposalIndex: U64 = index,
        lastValidBlockHeight: Long = 295_000_160L,
    ): Pair<ByteArray, PreparedTx> {
        val (voteWord, ixName) = when (action) {
            SignFlowAction.Approve -> "approve" to "proposal_approve"
            SignFlowAction.Reject -> "reject" to "proposal_reject"
            SignFlowAction.Cancel -> "cancel" to "proposal_cancel_v2"
            else -> "approve" to "proposal_approve"
        }
        val unsigned = VoteBuilder.transaction(multisig.value, proposalIndex.value, signer.value, voteWord, blockhashA)
        val prepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
            purpose = if (action == SignFlowAction.Execute) {
                PreparedTxPurpose.V_proposal_execute
            } else {
                PreparedTxPurpose.V_proposal_vote
            },
            multisig = multisig,
            transactionIndex = proposalIndex,
            feePayer = signer,
            requiredSigners = listOf(signer),
            squadsInstructions = listOf(ixName),
            preludePrograms = emptyList(),
            computeUnitLimit = 50_000L,
            heapBytes = null,
            lastValidBlockHeight = lastValidBlockHeight,
        )
        return unsigned.wire to prepared
    }

    @Test
    fun and07FetchBlockhashRequiresBothEndpointsToAgreeWithinProtocolValidityWindow() = runTest {
        val member = Address(WalletTestData.keyPair(401).address)
        val snap = proposalSnapshot(voters = listOf(member), executors = listOf(member), threshold = 1L)

        var primaryEpoch = epochInfoJson(blockHeight = 295_000_010L, slot = 318_000_010L)
        var secondaryEpoch = epochInfoJson(blockHeight = 295_000_010L, slot = 318_000_010L)
        var primaryBlockhash = blockhashA
        var secondaryBlockhash = blockhashA
        var primaryLastValid = 295_000_011L
        var secondaryLastValid = 295_000_160L
        var primaryBhSlot = 318_000_010L
        var secondaryBhSlot = 318_000_010L
        var primaryValidatesSecondary = false
        var secondaryValidatesPrimary = false

        val transport = RpcTransport { uri, body ->
            val req = ContractJson.codec.parseToJsonElement(body).jsonObject
            val id = req.getValue("id")
            val method = req.getValue("method").jsonPrimitive.content
            val isPrimary = uri.host == "rpc.alpha.example"
            when (method) {
                "getGenesisHash" -> rpcOk(id, JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
                "getEpochInfo" -> rpcOk(id, if (isPrimary) primaryEpoch else secondaryEpoch)
                "getLatestBlockhash" -> rpcOk(
                    id,
                    contextual(
                        buildJsonObject {
                            put("blockhash", if (isPrimary) primaryBlockhash else secondaryBlockhash)
                            put("lastValidBlockHeight", if (isPrimary) primaryLastValid else secondaryLastValid)
                        },
                        slot = if (isPrimary) primaryBhSlot else secondaryBhSlot,
                    ),
                )
                "isBlockhashValid" -> {
                    val queried = req.getValue("params").jsonArray[0].jsonPrimitive.content
                    val valid = if (isPrimary) {
                        queried == primaryBlockhash || (queried == secondaryBlockhash && primaryValidatesSecondary)
                    } else {
                        queried == secondaryBlockhash || (queried == primaryBlockhash && secondaryValidatesPrimary)
                    }
                    rpcOk(
                        id,
                        contextual(
                            JsonPrimitive(valid),
                            slot = if (isPrimary) primaryBhSlot else secondaryBhSlot,
                        ),
                    )
                }
                else -> error("Unexpected RPC method $method")
            }
        }

        val gateway = LiveSignChainGateway(
            primaryRpcEndpoint = primaryUrl,
            verificationRpcEndpoint = secondaryUrl,
            rpcTransport = transport,
            ioDispatcher = Dispatchers.Unconfined,
        )

        // 1. Primary deflates lastValidBlockHeight to maxHeight + 1 (295_000_011 vs honest 295_000_160) -> MUST refuse.
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))

        // 2. Both endpoints return deflated lastValidBlockHeight (295_000_011) outside height + 150 window -> MUST refuse.
        secondaryLastValid = 295_000_011L
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))

        // 3. Same blockhash, endpoints disagree on lastValidBlockHeight (even by 2 blocks) -> MUST refuse.
        primaryLastValid = 295_000_158L
        secondaryLastValid = 295_000_160L
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))

        // 4. Different blockhashes unknown to the other endpoint -> MUST refuse.
        primaryBlockhash = blockhashA
        secondaryBlockhash = blockhashB
        primaryLastValid = 295_000_160L
        secondaryLastValid = 295_000_160L
        primaryValidatesSecondary = false
        secondaryValidatesPrimary = false
        assertIs<BuildTransactionResult.Failure>(gateway.prepareTransaction(SignFlowAction.Approve, snap, member))

        // 5. Positive control: both agree on blockhash and lastValidBlockHeight within protocol window -> Prepared.
        secondaryBlockhash = blockhashA
        val sameAgreed = assertIs<BuildTransactionResult.Prepared>(
            gateway.prepareTransaction(SignFlowAction.Approve, snap, member),
        )
        assertEquals(295_000_160L, sameAgreed.preparedTx.lastValidBlockHeight)

        // 6. Positive control: secondary 2 blocks ahead, returns blockhashB, confirms blockhashA is valid -> Prepared
        // with conservative agreed lastValidBlockHeight >= agreed.maxHeight + 150 so neither endpoint can expire early.
        secondaryEpoch = epochInfoJson(blockHeight = 295_000_012L, slot = 318_000_012L)
        secondaryBlockhash = blockhashB
        secondaryLastValid = 295_000_162L
        secondaryBhSlot = 318_000_012L
        secondaryValidatesPrimary = true
        val crossVerified = assertIs<BuildTransactionResult.Prepared>(
            gateway.prepareTransaction(SignFlowAction.Approve, snap, member),
        )
        assertEquals(295_000_162L, crossVerified.preparedTx.lastValidBlockHeight)
    }

    @Test
    fun and12UnreadablePendingRecordBlocksUntilTwoEndpointSignatureCheckAndFailedSaveAbortsBeforeWalletOpens() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val signerPair = WalletTestData.keyPair(411)
        val signer = Address(signerPair.address)
        val sig1 = Sig(Base58.encode(ByteArray(64) { (it + 51).toByte() }))
        val sig2 = Sig(Base58.encode(ByteArray(64) { (it + 91).toByte() }))
        val signOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val sendOnlyCaps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), false, true)

        // Part A: Pending record missing lastValidBlockHeight must NOT be dropped silently; it must
        // survive unrelated writes, block the action until two-endpoint signature status decides it,
        // and settle once both endpoints report Landed.
        val fileA = "qa03b4.and12.unreadable.test"
        val prefsA = context.getSharedPreferences(fileA, Context.MODE_PRIVATE)
        prefsA.edit().clear().commit()
        val missingHeightJson = buildJsonObject {
            put("multisig", multisig.value)
            put("index", index.value)
            put("action", SignFlowAction.Approve.name)
            put("signer", signer.value)
            put("signature", sig1.value)
            put("recordedAtMs", 1_700_000_000_000L)
        }
        prefsA.edit()
            .putString(KeyValuePendingSubmissionStore.STORAGE_KEY, JsonArray(listOf(missingHeightJson)).toString())
            .commit()

        val storeA = PendingSubmissionStore.preferences(context, fileA)
        // Writing an unrelated proposal's pending record must preserve the unreadable entry verbatim.
        val unrelated = PendingSubmission(
            multisig = multisig,
            index = index2,
            action = SignFlowAction.Approve,
            signer = signer,
            signature = sig2,
            lastValidBlockHeight = 295_000_160L,
            recordedAtMs = 1_700_000_005_000L,
        )
        storeA.save(unrelated)
        val rawAfterSave = assertNotNull(prefsA.getString(KeyValuePendingSubmissionStore.STORAGE_KEY, null))
        assertTrue(
            rawAfterSave.contains(sig1.value),
            "Saving an unrelated pending entry must preserve unreadable records verbatim",
        )

        var checkResult: SignatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        var walletCallsA = 0
        val (wireApprove, preparedApprove) = preparedVoteFor(signer, SignFlowAction.Approve)
        val gatewayA = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult =
                SignReadResult.Success(
                    proposalSnapshot(proposalIndex = index, voters = listOf(signer), executors = listOf(signer), threshold = 1L),
                )

            override suspend fun prepareTransaction(
                action: SignFlowAction,
                snapshot: VerifiedProposalSnapshot,
                member: Address,
            ): BuildTransactionResult = BuildTransactionResult.Prepared(preparedApprove)

            override suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long): SignatureCheckResult =
                checkResult

            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult =
                ConfirmResult.TimedOut
        }
        val verifierA = TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(wireApprove) }
        val bridgeA = WalletBridge(
            transport = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                    walletCallsA++
                    error("wallet must not open while an unreadable pending record blocks the action")
                }
            },
            verifier = verifierA,
            store = MemoryAuthorizationStore(Authorization(null, signerPair.account("Signer"), "tok", null, signOnlyCaps)),
        )
        val holderA = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridgeA,
            gateway = gatewayA,
            verifier = verifierA,
            pendingSubmissionStore = storeA,
            nowMsProvider = { 1_700_000_010_000L },
        )

        holderA.approve(multisig, index)
        advanceUntilIdle()
        assertIs<SignPhase.Blocked>(
            holderA.state.value.phase,
            "Unreadable pending record must block the action with a typed Blocked state instead of unlocking Ready",
        )
        assertFalse(holderA.state.value.hold.enabled)
        assertEquals(0, walletCallsA)

        // Even if checkSignatureStatus would have declared Expired, missing lastValidBlockHeight must NOT unlock.
        checkResult = SignatureCheckResult.Expired(295_000_500L, 295_000_502L)
        holderA.retry()
        advanceUntilIdle()
        assertIs<SignPhase.Blocked>(holderA.state.value.phase)
        assertEquals(0, walletCallsA)

        // Once both endpoints agree the recovered signature Landed, re-check clears only that unreadable entry and settles.
        checkResult = SignatureCheckResult.Landed(
            SignatureStatus(sig1, 318_000_050L, Commitment.V_finalized, null),
        )
        holderA.retry()
        advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(
            assertIs<SignPhase.Result>(holderA.state.value.phase).outcome,
        )
        assertEquals(sig1, confirmed.signature)
        assertEquals(0, walletCallsA)
        assertEquals(unrelated, storeA.load(multisig, index2, SignFlowAction.Approve, signer))

        // Whole-blob corrupt JSON must block and must not be erased.
        prefsA.edit().putString(KeyValuePendingSubmissionStore.STORAGE_KEY, "{corrupt json").commit()
        holderA.approve(multisig, index)
        advanceUntilIdle()
        assertIs<SignPhase.Blocked>(holderA.state.value.phase)
        assertEquals("{corrupt json", prefsA.getString(KeyValuePendingSubmissionStore.STORAGE_KEY, null))

        // Part B: Failed save before the wallet is asked MUST abort BEFORE the wallet opens,
        // including Reject and Cancel on the wallet-sends (SignAndSend) path.
        val fileB = "qa03b4.and12.commit.fail.test"
        val failingPrefs = FailingCommitSharedPreferences(
            context.getSharedPreferences(fileB, Context.MODE_PRIVATE),
        )
        val failingContext = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = failingPrefs
        }
        val failingStore = PendingSubmissionStore.preferences(failingContext, fileB)

        for (action in listOf(SignFlowAction.Reject, SignFlowAction.Cancel)) {
            val status = if (action == SignFlowAction.Cancel) ProposalStatus.V_approved else ProposalStatus.V_active
            val (wireVote, preparedVote) = preparedVoteFor(signer, action)
            var walletSessions = 0
            var signAndSendCalls = 0
            val gatewayB = object : SignChainGateway {
                override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult =
                    SignReadResult.Success(
                        proposalSnapshot(voters = listOf(signer), executors = listOf(signer), status = status, threshold = 1L),
                    )

                override suspend fun prepareTransaction(
                    action: SignFlowAction,
                    snapshot: VerifiedProposalSnapshot,
                    member: Address,
                ): BuildTransactionResult = BuildTransactionResult.Prepared(preparedVote)

                override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult =
                    ConfirmResult.Confirmed(SignatureStatus(signature, 318_000_020L, Commitment.V_confirmed, null))
            }
            val transportB = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                    walletSessions++
                    val channel = object : WalletChannel {
                        override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                            WalletGrant("tok", listOf(signerPair.account("Signer")), null)
                        override suspend fun capabilities() = sendOnlyCaps
                        override suspend fun signAndSend(release: Release): ByteArray {
                            signAndSendCalls++
                            return signerPair.signTxMessage(release.transaction())
                        }
                        override suspend fun signTransactions(release: Release): ByteArray = error("unused")
                    }
                    return channel.block()
                }
            }
            val verifierB = TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(wireVote) }
            val bridgeB = WalletBridge(
                transport = transportB,
                verifier = verifierB,
                store = MemoryAuthorizationStore(Authorization(null, signerPair.account("Signer"), "tok", null, sendOnlyCaps)),
            )
            val holderB = SignFlowStateHolder.create(
                scope = this,
                walletBridge = bridgeB,
                gateway = gatewayB,
                verifier = verifierB,
                pendingSubmissionStore = failingStore,
                signRoute = SignRoute.SignAndSend,
                nowMsProvider = { 1_700_000_010_000L },
            )
            if (action == SignFlowAction.Reject) {
                holderB.reject(multisig, index)
            } else {
                holderB.cancel(multisig, index)
            }
            advanceUntilIdle()
            assertIs<SignPhase.Ready>(holderB.state.value.phase)
            holderB.onHoldProgress(1.0f)
            advanceUntilIdle()

            assertEquals(0, walletSessions, "$action on SignAndSend must abort before opening the wallet when save fails")
            assertEquals(0, signAndSendCalls, "$action must not call signAndSend when save fails")
            val failed = assertIs<SignResultOutcome.Failed>(
                assertIs<SignPhase.Result>(holderB.state.value.phase).outcome,
            )
            assertEquals("Not sent", failed.headline)
            assertFalse(failed.unsettled)
        }
    }

    @Test
    fun and13OtherMemberPendingExecutionIsAttributedToThatMemberNotConnectedSigner() = runTest {
        val memberAPair = WalletTestData.keyPair(421)
        val memberBPair = WalletTestData.keyPair(422)
        val memberA = Address(memberAPair.address)
        val memberB = Address(memberBPair.address)
        val sigA = Sig(Base58.encode(ByteArray(64) { (it + 61).toByte() }))
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val nowMs = 1_700_000_010_000L

        val pendingStore = PendingSubmissionStore.inMemory()
        pendingStore.save(
            PendingSubmission(
                multisig = multisig,
                index = index,
                action = SignFlowAction.Execute,
                signer = memberA,
                signature = sigA,
                lastValidBlockHeight = 295_000_160L,
                recordedAtMs = nowMs - 2_000L,
            ),
        )

        val checkGate = CompletableDeferred<SignatureCheckResult>()
        val approvedSnap = proposalSnapshot(
            voters = listOf(memberA, memberB),
            executors = listOf(memberA, memberB),
            status = ProposalStatus.V_approved,
            threshold = 2L,
            approved = listOf(memberA, memberB),
        )
        val (wireB, preparedB) = preparedVoteFor(memberB, SignFlowAction.Execute)
        val executeCheck = SimulationCheck(
            scope = SimulationCheckScope.V_execute,
            verdict = SimulationCheckVerdict.V_confirmed,
            unitsConsumed = 100_000L,
            diffs = emptyList(),
        )
        var directCheckResult: SignatureCheckResult? = null
        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult =
                SignReadResult.Success(approvedSnap)

            override suspend fun prepareTransaction(
                action: SignFlowAction,
                snapshot: VerifiedProposalSnapshot,
                member: Address,
            ): BuildTransactionResult = BuildTransactionResult.Prepared(preparedB, executeCheck = executeCheck)

            override suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long): SignatureCheckResult =
                directCheckResult ?: checkGate.await()

            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult =
                ConfirmResult.TimedOut
        }
        val verifier = TransactionVerifier { _, _, _ -> VerifierVerdict.Pass(wireB) }
        val bridgeB = WalletBridge(
            transport = object : WalletTransport {
                override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T =
                    error("wallet must not open while another member's execution is pending")
            },
            verifier = verifier,
            store = MemoryAuthorizationStore(Authorization(null, memberBPair.account("Member B"), "tok-b", null, caps)),
        )
        val holderB = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridgeB,
            gateway = gateway,
            verifier = verifier,
            pendingSubmissionStore = pendingStore,
            nowMsProvider = { nowMs },
        )

        // 1. While checking Member A's pending Execute, SignPhase.Sending must identify Member A as owner.
        holderB.execute(multisig, index)
        runCurrent()
        val sending = assertIs<SignPhase.Sending>(holderB.state.value.phase)
        assertEquals(sigA, sending.signature)
        assertEquals(memberB, holderB.state.value.signer?.address)
        assertEquals(
            memberA,
            readAddressProperty(sending, "pendingSigner"),
            "SignPhase.Sending must expose Member A as pendingSigner rather than showing Member B as owner",
        )

        // 2. When status is Unknown, SignResultOutcome.Failed must identify Member A and word it as theirs.
        checkGate.complete(SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE))
        advanceUntilIdle()
        val failedUnknown = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holderB.state.value.phase).outcome,
        )
        assertEquals(sigA, failedUnknown.signature)
        assertTrue(failedUnknown.unsettled)
        assertEquals(
            memberA,
            readAddressProperty(failedUnknown, "pendingSigner"),
            "SignResultOutcome.Failed must expose Member A as pendingSigner",
        )
        assertNotEquals("Check proposal", failedUnknown.headline)
        assertTrue(
            failedUnknown.message.contains(SignRules.shortAddress(memberA.value)),
            "Other member pending outcome must name that member (${SignRules.shortAddress(memberA.value)}), got: ${failedUnknown.message}",
        )

        // 3. Submit path when Member A's pending Execute resolves to Expired: must NOT show plain "Expired" as B's attempt.
        val prepareUseCase = PrepareSignUseCase(gateway, verifier, nowMsProvider = { nowMs })
        val submitUseCase = SubmitSignedActionUseCase(
            walletBridge = bridgeB,
            gateway = gateway,
            prepareUseCase = prepareUseCase,
            pendingSubmissionStore = pendingStore,
            nowMsProvider = { nowMs },
        )
        val contextB = PreparedSignContext(
            action = SignFlowAction.Execute,
            snapshot = approvedSnap,
            preparedTx = preparedB,
            intent = SignIntentFactory.intentFor(SignFlowAction.Execute, approvedSnap),
            executeCheck = executeCheck,
            preparedAtLocalMs = nowMs,
        )
        directCheckResult = SignatureCheckResult.Expired(295_000_200L, 295_000_202L)
        val submitExpired = assertIs<SubmitSignOutcome.Failed>(
            submitUseCase.execute(contextB, memberB) {},
        )
        assertEquals(
            memberA,
            readAddressProperty(submitExpired, "pendingSigner"),
            "SubmitSignOutcome.Failed must attribute Member A's expired execution to Member A",
        )
        assertNotEquals("Expired", submitExpired.headline)
        assertTrue(submitExpired.message.contains(SignRules.shortAddress(memberA.value)))
        assertNull(pendingStore.load(multisig, index, SignFlowAction.Execute, memberA))
    }

    private fun readAddressProperty(target: Any, name: String): Address? {
        val prop = target::class.memberProperties.firstOrNull { it.name == name }
        return prop?.getter?.call(target) as? Address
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
