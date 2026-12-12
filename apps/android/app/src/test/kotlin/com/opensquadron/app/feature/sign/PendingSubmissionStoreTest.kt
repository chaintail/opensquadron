package com.opensquadron.app.feature.sign

import android.content.Context
import android.content.SharedPreferences
import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore
import com.opensquadron.app.feature.links.PreferencesLinkStore
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTestData
import com.opensquadron.app.wallet.WalletTransport
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PendingSubmissionStoreTest {

    private val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val otherMultisig = Address("3rV9Y2j3K1m9Q7w4P6s8T2v5X1y9Z4b6C8d2F5h7J9kL")
    private val index = U64("9007199254740993")
    private val signer = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
    private val otherSigner = Address(Base58.encode(ByteArray(32) { (it + 42).toByte() }))
    private val sig1 = Sig(Base58.encode(ByteArray(64) { (it + 1).toByte() }))
    private val sig2 = Sig(Base58.encode(ByteArray(64) { (it + 65).toByte() }))
    private val sig3 = Sig(Base58.encode(ByteArray(64) { (it + 129).toByte() }))

    @Test
    fun preferencesPendingSubmissionStoreSurvivesProcessRestartClearsAndDropsCorruptData() {
        val context = RuntimeEnvironment.getApplication()
        val firstInstance = PreferencesPendingSubmissionStore(context)
        assertNull(firstInstance.load(multisig, index, SignFlowAction.Approve, signer))

        val saved = PendingSubmission(
            multisig = multisig,
            index = index,
            action = SignFlowAction.Approve,
            signer = signer,
            signature = sig1,
            lastValidBlockHeight = 400_000_000L,
            recordedAtMs = 1_700_000_010_000L,
        )
        firstInstance.save(saved)

        // New instance over the same SharedPreferences simulates a fresh process after process death.
        val restartedInstance = PreferencesPendingSubmissionStore(context)
        assertEquals(saved, restartedInstance.load(multisig, index, SignFlowAction.Approve, signer))
        assertEquals(saved, restartedInstance.findConflicting(multisig, index, SignFlowAction.ApproveAndExecute, signer))
        assertNull(restartedInstance.findConflicting(multisig, index, SignFlowAction.Reject, signer))

        // Different signer or different squadron must not see, conflict with, or overwrite this vote.
        assertNull(restartedInstance.load(multisig, index, SignFlowAction.Approve, otherSigner))
        assertNull(restartedInstance.findConflicting(multisig, index, SignFlowAction.Approve, otherSigner))
        assertNull(restartedInstance.findConflicting(multisig, index, SignFlowAction.ApproveAndExecute, otherSigner))
        assertNull(restartedInstance.load(otherMultisig, index, SignFlowAction.Approve, signer))
        val otherMemberVote = saved.copy(signer = otherSigner, signature = sig3)
        restartedInstance.save(otherMemberVote)
        assertEquals(saved, PreferencesPendingSubmissionStore(context).load(multisig, index, SignFlowAction.Approve, signer))
        assertEquals(otherMemberVote, PreferencesPendingSubmissionStore(context).load(multisig, index, SignFlowAction.Approve, otherSigner))

        // Overwrite same (multisig, index, action, signer) replaces cleanly; different action coexists.
        val executePending = saved.copy(action = SignFlowAction.Execute, signature = sig2)
        restartedInstance.save(executePending)
        assertEquals(2, PreferencesPendingSubmissionStore(context).loadForProposal(multisig, index, signer).size)
        assertEquals(1, PreferencesPendingSubmissionStore(context).loadForProposal(multisig, index, otherSigner).size)
        // Cross-member execution conflict detects Execute for another executor on the same squadron, not another squadron.
        assertEquals(executePending, restartedInstance.findConflicting(multisig, index, SignFlowAction.Execute, otherSigner))
        assertNull(restartedInstance.findConflicting(otherMultisig, index, SignFlowAction.Execute, otherSigner))

        // Clearing one signer's record leaves the other signer's and other action's records intact across restart.
        restartedInstance.clear(multisig, index, SignFlowAction.Approve, signer)
        val afterClear = PreferencesPendingSubmissionStore(context)
        assertNull(afterClear.load(multisig, index, SignFlowAction.Approve, signer))
        assertEquals(otherMemberVote, afterClear.load(multisig, index, SignFlowAction.Approve, otherSigner))
        assertEquals(executePending, afterClear.load(multisig, index, SignFlowAction.Execute, signer))
        afterClear.clear(multisig, index, SignFlowAction.Execute, signer)
        afterClear.clear(multisig, index, SignFlowAction.Approve, otherSigner)
        assertNull(PreferencesPendingSubmissionStore(context).load(multisig, index, SignFlowAction.Execute, signer))

        // Corrupt JSON or invalid fields fail closed without throwing.
        val prefs = context.getSharedPreferences(PreferencesPendingSubmissionStore.DEFAULT_FILE, Context.MODE_PRIVATE)
        prefs.edit().putString(KeyValuePendingSubmissionStore.STORAGE_KEY, "{corrupt json").commit()
        assertEquals(emptyList(), PreferencesPendingSubmissionStore(context).loadForProposal(multisig, index, signer))

        prefs.edit().putString(
            KeyValuePendingSubmissionStore.STORAGE_KEY,
            """[{"multisig":"bad","index":"1","action":"Approve","signer":"bad","signature":"bad","lastValidBlockHeight":1,"recordedAtMs":1}]""",
        ).commit()
        assertEquals(emptyList(), PreferencesPendingSubmissionStore(context).loadForProposal(multisig, index, signer))
    }

    @Test
    fun keyValuePendingSubmissionStoreAcceptsSynchronousStoreRejectsAsyncPreferencesLinkStoreAndChecksCommit() {
        val memoryKv = InMemoryLinkStore()
        val entry = PendingSubmission(
            multisig = multisig,
            index = index,
            action = SignFlowAction.Execute,
            signer = signer,
            signature = sig1,
            lastValidBlockHeight = 400_000_123L,
            recordedAtMs = 1_700_000_020_000L,
        )
        KeyValuePendingSubmissionStore(memoryKv).save(entry)
        assertEquals(entry, KeyValuePendingSubmissionStore(memoryKv).load(multisig, index, SignFlowAction.Execute, signer))
        assertNull(KeyValuePendingSubmissionStore(memoryKv).load(multisig, index, SignFlowAction.Execute, otherSigner))
        KeyValuePendingSubmissionStore(memoryKv).clear(multisig, index, SignFlowAction.Execute, signer)
        assertNull(KeyValuePendingSubmissionStore(memoryKv).load(multisig, index, SignFlowAction.Execute, signer))

        val context = RuntimeEnvironment.getApplication()
        val prefsKv = PreferencesLinkStore(context, fileName = "opensquadron.sign.kv.test")
        assertFailsWith<IllegalArgumentException> { PendingSubmissionStore.fromKeyValue(prefsKv) }
        assertFailsWith<IllegalArgumentException> { KeyValuePendingSubmissionStore(prefsKv) }

        val realPrefs = context.getSharedPreferences("opensquadron.sign.commit.fail.test", Context.MODE_PRIVATE)
        val failingPrefs = object : SharedPreferences by realPrefs {
            override fun edit(): SharedPreferences.Editor {
                val delegate = realPrefs.edit()
                return object : SharedPreferences.Editor by delegate {
                    override fun commit(): Boolean = false
                }
            }
        }
        assertFailsWith<PendingSubmissionPersistenceException> {
            PreferencesPendingSubmissionStore(failingPrefs).save(entry)
        }
    }

    @Test
    fun signFlowHolderSurvivesProcessDeathViaPreferencesPendingSubmissionStore() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val fileName = "opensquadron.sign.holder.restart.test"
        val signerPair = WalletTestData.keyPair(250)
        val signerAddress = Address(signerPair.address)
        val account = signerPair.account("Seeker Key")
        val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
        val blockhash = Base58.encode(ByteArray(32) { (it + 19).toByte() })

        val proposalPda = Address(SquadsPda.proposal(multisig.value, index.value).pubkey)
        val txPda = Address(SquadsPda.transaction(multisig.value, index.value).pubkey)
        val snapshot = VerifiedProposalSnapshot(
            proposal = ProposalView(
                multisig = multisig,
                index = index,
                kind = ProposalViewKind.V_vault,
                status = ProposalStatus.V_active,
                stale = false,
                statusAt = 1_700_000_000_000L,
                threshold = 1L,
                rejectCutoff = 1L,
                approved = emptyList(),
                rejected = emptyList(),
                cancelled = emptyList(),
                creator = signerAddress,
                vaultIndex = 0L,
                actions = listOf(opensquadron.chaincore.model.DecodedActionMemo(detail = "Persistence test")),
                flags = emptyList(),
                read = VerifiedRead(emptyList(), listOf("https://rpc.alpha.example", "https://rpc.beta.test"), true),
                pdas = ProposalViewPdas(txPda, proposalPda),
            ),
            voters = listOf(signerAddress),
            executors = listOf(signerAddress),
            timeLockSec = 0L,
            slot = 100L,
            payload = byteArrayOf(1),
            transactionAccountBytes = byteArrayOf(1),
            chainNowMs = 1_700_000_010_000L,
            readAtLocalMs = 1_700_000_010_000L,
        )
        val unsigned = VoteBuilder.transaction(multisig.value, index.value, signerAddress.value, "approve", blockhash)
        val prepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
            purpose = PreparedTxPurpose.V_proposal_vote,
            multisig = multisig,
            transactionIndex = index,
            feePayer = signerAddress,
            requiredSigners = listOf(signerAddress),
            squadsInstructions = listOf("proposal_approve"),
            preludePrograms = emptyList(),
            computeUnitLimit = 50_000L,
            heapBytes = null,
            lastValidBlockHeight = 400_000_000L,
        )

        var checkResult: SignatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        val gateway = object : SignChainGateway {
            override suspend fun readVerifiedProposal(multisig: Address, index: U64) = SignReadResult.Success(snapshot)
            override suspend fun prepareTransaction(action: SignFlowAction, snapshot: VerifiedProposalSnapshot, member: Address) =
                BuildTransactionResult.Prepared(prepared)
            override suspend fun sendSignedTransaction(signedTransaction: ByteArray) =
                SendResult.Failure("timeout after write")
            override suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long) = checkResult
            override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long) = ConfirmResult.TimedOut
        }

        // Process 1: signs, broadcast times out, writes pending record to SharedPreferences with commit().
        var wallet1Sessions = 0
        val transport1 = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                wallet1Sessions++
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok", listOf(account), null)
                    override suspend fun capabilities() = caps
                    override suspend fun signAndSend(release: Release): ByteArray = error("unused")
                    override suspend fun signTransactions(release: Release): ByteArray =
                        signerPair.signTransaction(release.transaction(), slot = 0)
                }
                return channel.block()
            }
        }
        val bridge1 = WalletBridge(
            transport = transport1,
            verifier = { _, _, _ -> com.opensquadron.app.wallet.VerifierVerdict.Pass(unsigned.wire) },
            store = MemoryAuthorizationStore(Authorization(null, account, "tok", null, caps)),
        )
        val holder1 = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridge1,
            gateway = gateway,
            verifier = { _, _, _ -> com.opensquadron.app.wallet.VerifierVerdict.Pass(unsigned.wire) },
            pendingSubmissionStore = PendingSubmissionStore.preferences(context, fileName),
            nowMsProvider = { 1_700_000_010_000L },
        )
        holder1.approve(multisig, index)
        advanceUntilIdle()
        holder1.onHoldProgress(1.0f)
        advanceUntilIdle()
        val firstFailed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder1.state.value.phase).outcome)
        assertTrue(firstFailed.unsettled)
        val sig = assertNotNull(firstFailed.signature)
        assertEquals(1, wallet1Sessions)

        // Process 2: brand-new holder + brand-new PreferencesPendingSubmissionStore over Android SharedPreferences.
        var wallet2Sessions = 0
        val transport2 = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                wallet2Sessions++
                error("must not open wallet while persisted pending send is undecided")
            }
        }
        val bridge2 = WalletBridge(
            transport = transport2,
            verifier = { _, _, _ -> com.opensquadron.app.wallet.VerifierVerdict.Pass(unsigned.wire) },
            store = MemoryAuthorizationStore(Authorization(null, account, "tok", null, caps)),
        )
        val holder2 = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridge2,
            gateway = gateway,
            verifier = { _, _, _ -> com.opensquadron.app.wallet.VerifierVerdict.Pass(unsigned.wire) },
            pendingSubmissionStore = PendingSubmissionStore.preferences(context, fileName),
            nowMsProvider = { 1_700_000_020_000L },
        )
        holder2.approve(multisig, index)
        advanceUntilIdle()
        val secondFailed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder2.state.value.phase).outcome)
        assertTrue(secondFailed.unsettled)
        assertEquals(sig, secondFailed.signature)
        assertEquals(PendingSendOutcome.Unknown, secondFailed.pendingOutcome)
        assertEquals(0, wallet2Sessions)

        // Both endpoints decide Landed -> clears SharedPreferences and confirms with zero wallet calls.
        checkResult = SignatureCheckResult.Landed(
            SignatureStatus(sig, 105L, Commitment.V_confirmed, null),
        )
        holder2.retry()
        advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder2.state.value.phase).outcome)
        assertEquals(sig, confirmed.signature)
        assertEquals(0, wallet2Sessions)
        assertNull(PendingSubmissionStore.preferences(context, fileName).load(multisig, index, SignFlowAction.Approve, signerAddress))
    }

    @Test
    fun unreadableEntriesFailClosedPreserveVerbatimAndSupportTargetedClearAndInMemoryFallback() {
        val kv = InMemoryLinkStore()
        val store = KeyValuePendingSubmissionStore(kv)
        val otherIndex = U64("9007199254740994")

        // 1. Entry with non-integer lastValidBlockHeight ("123" string) fails closed via findConflict,
        // recovers signature/signer/action, and is preserved verbatim across unrelated save & clear.
        val stringHeightRaw =
            """{"multisig":"${multisig.value}","index":"${index.value}","action":"Approve","signer":"${signer.value}","signature":"${sig1.value}","lastValidBlockHeight":"123","recordedAtMs":1700000000000}"""
        kv.putString(KeyValuePendingSubmissionStore.STORAGE_KEY, "[$stringHeightRaw]")

        val conflict = assertIs<PendingConflict.Unreadable>(
            store.findConflict(multisig, index, SignFlowAction.Approve, signer),
        )
        assertEquals(sig1, conflict.signature)
        assertEquals(signer, conflict.pendingSigner)
        assertEquals(SignFlowAction.Approve, conflict.pendingAction)
        assertNotNull(conflict.rawEntry)
        assertNull(store.findConflict(multisig, index, SignFlowAction.Approve, otherSigner))
        assertNull(store.findConflict(multisig, otherIndex, SignFlowAction.Approve, signer))

        val unrelated = PendingSubmission(
            multisig = multisig,
            index = otherIndex,
            action = SignFlowAction.Approve,
            signer = signer,
            signature = sig2,
            lastValidBlockHeight = 295_000_160L,
            recordedAtMs = 1_700_000_010_000L,
        )
        store.save(unrelated)
        store.clear(multisig, otherIndex, SignFlowAction.Approve, signer)
        val afterClear = assertIs<PendingConflict.Unreadable>(
            store.findConflict(multisig, index, SignFlowAction.Approve, signer),
        )
        assertEquals(sig1, afterClear.signature)

        // Clearing ONLY that targeted unreadable entry removes it cleanly.
        store.clearUnreadableEntry(afterClear.rawEntry!!)
        assertNull(store.findConflict(multisig, index, SignFlowAction.Approve, signer))
        assertNull(kv.getString(KeyValuePendingSubmissionStore.STORAGE_KEY))

        // 2. Entry with bad base58 multisig cannot be scoped -> blocks every proposal and action.
        kv.putString(
            KeyValuePendingSubmissionStore.STORAGE_KEY,
            """[{"multisig":"bad","index":"1","action":"Approve","signer":"${signer.value}","signature":"${sig1.value}","lastValidBlockHeight":100,"recordedAtMs":1}]""",
        )
        assertIs<PendingConflict.Unreadable>(
            store.findConflict(otherMultisig, otherIndex, SignFlowAction.Reject, otherSigner),
        )

        // 3. Whole-blob corrupt JSON blocks everything and refuses verifyWritable()/save() without erasing blob.
        kv.putString(KeyValuePendingSubmissionStore.STORAGE_KEY, "{not-an-array")
        val wholeCorrupt = assertIs<PendingConflict.Unreadable>(
            store.findConflict(multisig, index, SignFlowAction.Approve, signer),
        )
        assertTrue(wholeCorrupt.wholeStoreCorrupt)
        assertFailsWith<PendingSubmissionPersistenceException> { store.verifyWritable() }
        assertFailsWith<PendingSubmissionPersistenceException> { store.save(unrelated) }
        assertEquals("{not-an-array", kv.getString(KeyValuePendingSubmissionStore.STORAGE_KEY))

        // 4. Failing LinkKeyValueStore throws on verifyWritable() before any wallet opens; in-memory fallback works.
        val throwingKv = object : LinkKeyValueStore {
            override fun getString(key: String): String? = null
            override fun putString(key: String, value: String) {
                throw IllegalStateException("disk full")
            }
            override fun remove(key: String) {}
        }
        val throwingStore = KeyValuePendingSubmissionStore(throwingKv)
        assertFailsWith<PendingSubmissionPersistenceException> { throwingStore.verifyWritable() }
        throwingStore.retainInMemoryFallback(unrelated)
        val fallbackConflict = assertIs<PendingConflict.Valid>(
            throwingStore.findConflict(multisig, otherIndex, SignFlowAction.Approve, signer),
        )
        assertEquals(unrelated, fallbackConflict.submission)
        throwingStore.clear(multisig, otherIndex, SignFlowAction.Approve, signer)
        assertNull(throwingStore.findConflict(multisig, otherIndex, SignFlowAction.Approve, signer))
    }
}
