package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletAccount
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletFailure
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTestData
import com.opensquadron.app.wallet.WalletTransport
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.nio.file.Path
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.DecodedAction
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCollateral
import opensquadron.chaincore.model.DecodedActionTransfer
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ProposalViewPdas
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskFlag
import opensquadron.chaincore.model.RiskFlagEnforcement
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.SettlementRefundPending
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckScope
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.model.VerifiedReadAccountsItem
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.ApprovalExecutionBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.execute.ExecuteBuilder
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SignFlowStateHolderTest {

    private val repoRoot: Path = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private val vaultTxVectorBytes: ByteArray by lazy {
        val text = repoRoot.resolve("packages/vectors/out/squads/accounts.json").toFile().readText(Charsets.UTF_8)
        val doc = Json.parseToJsonElement(text).jsonObject
        val row = doc.getValue("cases").jsonArray
            .map { it.jsonObject }
            .first { it.getValue("name").jsonPrimitive.content == "vault_transaction_transfer_no_lookup" }
        hexToBytes(row.getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content)
    }

    internal val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    internal val proposalIndex = U64("9007199254740993")
    internal val vault0 = Address("2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE")
    private val recipient = Address("Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A")
    internal val member1 = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
    private val member2Pair = WalletTestData.keyPair(202)
    internal val member2 = Address(member2Pair.address)
    private val observer = Address(Base58.encode(ByteArray(32) { 77 }))
    private val recentBlockhash = Base58.encode(ByteArray(32) { (it + 11).toByte() })

    private val member2Account: WalletAccount by lazy {
        member2Pair.account("Seed Vault Key")
    }

    private val defaultCaps = WalletCapabilities(
        maxTransactionsPerRequest = 1,
        versions = setOf(TxVersion.Legacy, TxVersion.V0),
        signAndSend = true,
        signTransactions = false,
    )

    private val signOnlyCaps = defaultCaps.copy(signTransactions = true)

    internal class FakeMwaWallet(
        private val account: WalletAccount,
        var capabilities: WalletCapabilities,
        var onSignAndSend: suspend (Release) -> ByteArray,
        var onSignTransactions: suspend (Release) -> ByteArray = { error("unexpected signTransactions") },
    ) : WalletTransport {
        var sessionCount = 0
        val payloadsPerSession = mutableListOf<Int>()
        val signedTransactions = mutableListOf<ByteArray>()
        val signAndSendCalls = mutableListOf<ByteArray>()
        val signTransactionCalls = mutableListOf<ByteArray>()

        override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
            sessionCount++
            var payloadsInThisSession = 0
            val channel = object : WalletChannel {
                override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant =
                    WalletGrant("tok-$sessionCount", listOf(account), "https://seedvault.example/mwa")

                override suspend fun capabilities(): WalletCapabilities = capabilities

                override suspend fun signAndSend(release: Release): ByteArray {
                    payloadsInThisSession++
                    val bytes = release.transaction()
                    signedTransactions += bytes
                    signAndSendCalls += bytes
                    return onSignAndSend(release)
                }

                override suspend fun signTransactions(release: Release): ByteArray {
                    payloadsInThisSession++
                    val bytes = release.transaction()
                    signedTransactions += bytes
                    signTransactionCalls += bytes
                    return onSignTransactions(release)
                }
            }
            return try {
                channel.block()
            } finally {
                payloadsPerSession += payloadsInThisSession
            }
        }
    }

    internal inner class MutableChainState(
        var status: ProposalStatus = ProposalStatus.V_active,
        var statusAtMs: Long = 1_700_000_000_000L,
        var timeLockSec: Long = 60L,
        var threshold: Long = 2L,
        var stale: Boolean = false,
        var approved: MutableList<Address> = mutableListOf(member1),
        var rejected: MutableList<Address> = mutableListOf(),
        var cancelled: MutableList<Address> = mutableListOf(),
        var voters: List<Address> = listOf(member1, member2),
        var executors: List<Address> = listOf(member1, member2),
        var actions: List<DecodedAction> = listOf(
            DecodedActionTransfer(
                asset = AssetRef(AssetMint("SOL"), "SOL", 9L),
                from = vault0,
                to = recipient,
                amount = Exact("9007199.254740993"),
            ),
        ),
        var flags: List<RiskFlag> = emptyList(),
        var preApprovalSimulation: SimulationCheck? = null,
        var chainNowMs: Long = 1_700_000_005_000L,
        var snapshotSlot: Long = 318_000_100L,
        var roster: List<Address>? = null,
        var alterView: (ProposalView) -> ProposalView = { it },
        var endpointMismatch: Boolean = false,
        var executeSimulation: SimulationCheck = SimulationCheck(
            scope = SimulationCheckScope.V_execute,
            verdict = SimulationCheckVerdict.V_confirmed,
            unitsConsumed = 135_000L,
            diffs = emptyList(),
        ),
        var confirmResult: ConfirmResult? = null,
        var sendResult: SendResult? = null,
        var onSendSignedTransaction: (suspend (ByteArray) -> SendResult?)? = null,
        var signatureCheckResult: SignatureCheckResult? = null,
    ) {
        var sendCalls = 0
        var confirmCalls = 0
        var signatureCheckCalls = 0
        var dispatchExpiryCalls = 0
        var dispatchExpirySlot: Long? = null
        var prepareCalls = 0
        var readCalls = 0

        fun snapshot(readAtLocalMs: Long): VerifiedProposalSnapshot {
            val proposalPda = Address(SquadsPda.proposal(multisig.value, proposalIndex.value).pubkey)
            val txPda = Address(SquadsPda.transaction(multisig.value, proposalIndex.value).pubkey)
            val vaultTx = SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, vaultTxVectorBytes, "VaultTransaction")
                as VaultTransactionAccount
            val payload = MessageCodec.compact(vaultTx.message)
            val executableAt = if (status == ProposalStatus.V_approved) statusAtMs + timeLockSec * 1000L else null
            val verifiedRead = VerifiedRead(
                accounts = listOf(
                    VerifiedReadAccountsItem(multisig, SignCrypto.sha256Hex(byteArrayOf(1)), snapshotSlot),
                    VerifiedReadAccountsItem(proposalPda, SignCrypto.sha256Hex(byteArrayOf(2)), snapshotSlot),
                    VerifiedReadAccountsItem(txPda, SignCrypto.sha256Hex(vaultTxVectorBytes), snapshotSlot),
                ),
                endpoints = listOf("https://rpc.alpha.example/rpc", "https://rpc.beta.test/rpc"),
                match = true,
            )
            val view = ProposalView(
                multisig = multisig,
                index = proposalIndex,
                kind = ProposalViewKind.V_vault,
                status = status,
                stale = stale,
                statusAt = statusAtMs,
                executableAt = executableAt,
                threshold = threshold,
                rejectCutoff = (voters.size - threshold + 1L).coerceAtLeast(1L),
                approved = approved.toList(),
                rejected = rejected.toList(),
                cancelled = cancelled.toList(),
                creator = member1,
                vaultIndex = 0L,
                actions = actions,
                flags = flags,
                simulation = preApprovalSimulation,
                read = verifiedRead,
                pdas = ProposalViewPdas(transaction = txPda, proposal = proposalPda),
                innerMessageB64 = Base64.getEncoder().encodeToString(payload),
            )
            return VerifiedProposalSnapshot(
                proposal = alterView(view),
                voters = voters,
                executors = executors,
                members = roster ?: (voters + executors),
                timeLockSec = timeLockSec,
                slot = snapshotSlot,
                payload = payload,
                transactionAccountBytes = vaultTxVectorBytes,
                chainNowMs = chainNowMs,
                readAtLocalMs = readAtLocalMs,
            )
        }
    }

    internal inner class FakeSignGateway(
        val chain: MutableChainState,
        private val nowMs: () -> Long,
    ) : SignChainGateway {
        override suspend fun expiredDispatchSlot(lastValidBlockHeight: Long): Long? {
            chain.dispatchExpiryCalls++
            return chain.dispatchExpirySlot
        }

        override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult {
            chain.readCalls++
            if (chain.endpointMismatch) {
                val read = VerifiedRead(
                    accounts = listOf(
                        VerifiedReadAccountsItem(multisig, SignCrypto.sha256Hex(byteArrayOf(1)), 318_000_000L),
                    ),
                    endpoints = listOf("https://rpc.alpha.example/rpc", "https://rpc.beta.test/rpc"),
                    match = false,
                )
                return SignReadResult.EndpointMismatch(read.endpoints, read)
            }
            return SignReadResult.Success(chain.snapshot(nowMs()))
        }

        override suspend fun prepareTransaction(
            action: SignFlowAction,
            snapshot: VerifiedProposalSnapshot,
            member: Address,
        ): BuildTransactionResult {
            chain.prepareCalls++
            if (chain.endpointMismatch) {
                return SignReadResult.EndpointMismatch(
                    listOf("https://rpc.alpha.example/rpc", "https://rpc.beta.test/rpc"),
                ).let { BuildTransactionResult.EndpointMismatch(it.endpoints, it.read) }
            }
            return when (action) {
                SignFlowAction.Approve, SignFlowAction.Reject, SignFlowAction.Cancel -> {
                    val (voteWord, ixName) = when (action) {
                        SignFlowAction.Approve -> "approve" to "proposal_approve"
                        SignFlowAction.Reject -> "reject" to "proposal_reject"
                        SignFlowAction.Cancel -> "cancel" to "proposal_cancel_v2"
                        else -> error("unreachable")
                    }
                    val unsigned = VoteBuilder.transaction(
                        multisig = snapshot.proposal.multisig.value,
                        index = snapshot.proposal.index.value,
                        member = member.value,
                        vote = voteWord,
                        blockhash = recentBlockhash,
                        computeUnits = LiveSignChainGateway.VOTE_COMPUTE_FLOOR,
                    )
                    BuildTransactionResult.Prepared(
                        PreparedTx(
                            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
                            purpose = PreparedTxPurpose.V_proposal_vote,
                            multisig = snapshot.proposal.multisig,
                            transactionIndex = snapshot.proposal.index,
                            feePayer = member,
                            requiredSigners = unsigned.requiredSigners.map(::Address),
                            squadsInstructions = listOf(ixName),
                            preludePrograms = emptyList(),
                            computeUnitLimit = LiveSignChainGateway.VOTE_COMPUTE_FLOOR.toLong(),
                            heapBytes = null,
                            lastValidBlockHeight = 400_000_000L,
                        ),
                    )
                }

                SignFlowAction.Execute -> {
                    val sim = chain.executeSimulation
                    if (sim.verdict != SimulationCheckVerdict.V_confirmed) {
                        return BuildTransactionResult.ExecuteSimulationFailed(sim)
                    }
                    val used = sim.unitsConsumed ?: 135_000L
                    val units = minOf(
                        LiveSignChainGateway.MAX_COMPUTE_UNITS.toLong(),
                        maxOf(((used * 12L) + 9L) / 10L, LiveSignChainGateway.EXECUTE_COMPUTE_FLOOR.toLong()),
                    ).toInt()
                    val unsigned = ExecuteBuilder.transaction(
                        multisig = snapshot.proposal.multisig.value,
                        index = snapshot.proposal.index.value,
                        member = member.value,
                        blockhash = recentBlockhash,
                        vaultTransactionData = snapshot.transactionAccountBytes,
                        computeUnits = units,
                        heapBytes = LiveSignChainGateway.DEFAULT_EXECUTE_HEAP_BYTES,
                    )
                    BuildTransactionResult.Prepared(
                        PreparedTx(
                            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
                            purpose = PreparedTxPurpose.V_proposal_execute,
                            multisig = snapshot.proposal.multisig,
                            transactionIndex = snapshot.proposal.index,
                            feePayer = member,
                            requiredSigners = unsigned.requiredSigners.map(::Address),
                            squadsInstructions = listOf("vault_transaction_execute"),
                            preludePrograms = emptyList(),
                            computeUnitLimit = units.toLong(),
                            heapBytes = LiveSignChainGateway.DEFAULT_EXECUTE_HEAP_BYTES.toLong(),
                            lastValidBlockHeight = 400_000_000L,
                        ),
                        executeCheck = sim,
                    )
                }

                SignFlowAction.ApproveAndExecute -> {
                    val sim = chain.executeSimulation
                    if (sim.verdict != SimulationCheckVerdict.V_confirmed) {
                        return BuildTransactionResult.ExecuteSimulationFailed(sim)
                    }
                    val units = LiveSignChainGateway.EXECUTE_COMPUTE_FLOOR
                    val unsigned = ApprovalExecutionBuilder.vault(
                        multisig = snapshot.proposal.multisig.value,
                        index = snapshot.proposal.index.value,
                        member = member.value,
                        blockhash = recentBlockhash,
                        timeLockSeconds = snapshot.timeLockSec,
                        vaultTransactionData = snapshot.transactionAccountBytes,
                        computeUnits = units,
                        heapBytes = LiveSignChainGateway.DEFAULT_EXECUTE_HEAP_BYTES,
                    )
                    BuildTransactionResult.Prepared(
                        PreparedTx(
                            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
                            purpose = PreparedTxPurpose.V_proposal_vote,
                            multisig = snapshot.proposal.multisig,
                            transactionIndex = snapshot.proposal.index,
                            feePayer = member,
                            requiredSigners = unsigned.requiredSigners.map(::Address),
                            squadsInstructions = listOf("proposal_approve", "vault_transaction_execute"),
                            preludePrograms = emptyList(),
                            computeUnitLimit = units.toLong(),
                            heapBytes = LiveSignChainGateway.DEFAULT_EXECUTE_HEAP_BYTES.toLong(),
                            lastValidBlockHeight = 400_000_000L,
                        ),
                        executeCheck = sim,
                    )
                }
            }
        }

        override suspend fun sendSignedTransaction(signedTransaction: ByteArray): SendResult {
            chain.sendCalls++
            val parsed = TransactionWire.parse(signedTransaction)
                ?: return SendResult.Failure("Unparseable signed transaction.")
            chain.onSendSignedTransaction?.invoke(signedTransaction)?.let { return it }
            return chain.sendResult ?: SendResult.Sent(Sig(Base58.encode(parsed.signatures[0])))
        }

        override suspend fun checkSignatureStatus(
            signature: Sig,
            lastValidBlockHeight: Long,
        ): SignatureCheckResult {
            chain.signatureCheckCalls++
            return chain.signatureCheckResult ?: super.checkSignatureStatus(signature, lastValidBlockHeight)
        }

        override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult {
            chain.confirmCalls++
            return chain.confirmResult ?: ConfirmResult.Confirmed(
                SignatureStatus(
                    signature = signature,
                    slot = 318_000_050L,
                    confirmationStatus = Commitment.V_confirmed,
                    err = null,
                ),
            )
        }
    }

    private fun connectedStore(
        account: WalletAccount = member2Account,
        capabilities: WalletCapabilities = signOnlyCaps,
    ): MemoryAuthorizationStore =
        MemoryAuthorizationStore(
            Authorization(
                walletPackage = "com.solanamobile.seedvault.wallet",
                account = account,
                authToken = "tok-initial",
                walletUriBase = "https://seedvault.example/mwa",
                capabilities = capabilities,
            ),
        )

    internal fun TestScope.createHarness(
        chain: MutableChainState = MutableChainState(),
        capabilities: WalletCapabilities = signOnlyCaps,
        savedCapabilities: WalletCapabilities = capabilities,
        store: MemoryAuthorizationStore = connectedStore(capabilities = savedCapabilities),
        pendingSubmissionStore: PendingSubmissionStore = PendingSubmissionStore.inMemory(),
        nowMs: () -> Long,
        settlementTracker: SettlementTracker = SettlementTracker.None,
        reviewStillValid: suspend (PreparedSignContext) -> Boolean = { true },
        scopeStillValid: (Boolean) -> Boolean = { true },
        onBridge: (WalletBridge) -> Unit = {},
        signRoute: SignRoute? = null,
        onSignAndSend: suspend (Release) -> ByteArray = { release -> member2Pair.signTxMessage(release.transaction()) },
        onSignTransactions: suspend (Release) -> ByteArray = { release -> member2Pair.signTransaction(release.transaction()) },
    ): Triple<SignFlowStateHolder, FakeMwaWallet, FakeSignGateway> {
        val evidenceStore = VerifiedEvidenceStore()
        val verifier = SignTransactionVerifier(evidenceStore)
        val wallet = FakeMwaWallet(member2Account, capabilities, onSignAndSend, onSignTransactions)
        val bridge = WalletBridge(
            transport = wallet, verifier = verifier, store = store,
            beforeRelease = evidenceStore::beforeRelease,
        )
        onBridge(bridge)
        val gateway = FakeSignGateway(chain, nowMs)
        val holder = SignFlowStateHolder.create(
            scope = this,
            walletBridge = bridge,
            gateway = gateway,
            verifier = verifier,
            evidenceStore = evidenceStore,
            pendingSubmissionStore = pendingSubmissionStore,
            settlementTracker = settlementTracker,
            signRoute = signRoute,
            nowMsProvider = nowMs,
            settlementPollIntervalMs = 1_000L,
            settlementMaxPolls = 10,
            reviewStillValid = reviewStillValid,
            scopeStillValid = scopeStillValid,
        )
        return Triple(holder, wallet, gateway)
    }

    // -------------------------------------------------------------------------
    // Acceptance 1: fake wallet approve then execute after the time lock
    // -------------------------------------------------------------------------
    @Test
    fun approveThenExecuteAfterTimeLockWithFakeWallet() = runTest {
        var nowMs = 1_700_000_010_000L
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            statusAtMs = 1_700_000_000_000L,
            timeLockSec = 60L,
            threshold = 2L,
            approved = mutableListOf(member1),
            chainNowMs = nowMs,
        )
        // Signing alone cannot change the chain. Apply each transition when the app sends.
        chain.onSendSignedTransaction = {
            if (chain.status == ProposalStatus.V_active) {
                chain.approved.add(member2)
                chain.status = ProposalStatus.V_approved
                chain.statusAtMs = chain.chainNowMs
            } else if (chain.status == ProposalStatus.V_approved) {
                chain.status = ProposalStatus.V_executed
                chain.statusAtMs = chain.chainNowMs
            }
            null
        }
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { nowMs })

        // Step 1: Approve
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()

        val readyApprove = holder.state.value
        assertIs<SignPhase.Ready>(readyApprove.phase)
        assertEquals(SignFlowAction.Approve, readyApprove.action)
        assertTrue(readyApprove.hold.enabled)
        assertEquals("Hold to approve", readyApprove.hold.label)
        assertEquals(SignRules.HOLD_DURATION_NORMAL_MS, readyApprove.hold.durationMs)
        assertEquals("Seed Vault", readyApprove.signer?.walletLabel)

        // Partial hold advances progress without opening wallet.
        holder.onHoldStarted()
        holder.onHoldProgress(0.5f)
        assertEquals(HoldUiPhase.Holding, holder.state.value.hold.phase)
        assertEquals(0.5f, holder.state.value.hold.progress)
        assertEquals("Keep holding", holder.state.value.hold.label)
        assertEquals(0, wallet.sessionCount)

        // Complete hold -> opens wallet session #1 (1 tx).
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()

        val approvedState = holder.state.value
        val approvedOutcome = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(approvedState.phase).outcome)
        assertEquals("Approved", approvedOutcome.resultWord)
        assertEquals(2, approvedOutcome.proposalAfter?.approvedCount)
        assertEquals(ProposalStatus.V_approved, approvedOutcome.proposalAfter?.status)
        assertEquals(60_000L, approvedOutcome.unlockRemainingMs)
        assertEquals(1, approvedState.walletSessionsCompleted)
        assertEquals(1, wallet.sessionCount)
        assertEquals(listOf(1), wallet.payloadsPerSession)

        // Step 2: Attempt execute 10 seconds into the 60-second time lock -> locked.
        nowMs += 10_000L
        chain.chainNowMs = nowMs
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()

        val lockedState = holder.state.value
        val timeLocked = assertIs<SignBlock.TimeLocked>(assertIs<SignPhase.Blocked>(lockedState.phase).block)
        assertEquals(50_000L, timeLocked.remainingMs)
        assertEquals("Unlocks in 0:50", timeLocked.message)
        assertFalse(lockedState.hold.enabled)
        assertEquals(HoldUiPhase.Locked, lockedState.hold.phase)

        // Trying to hold while time-locked never opens the wallet.
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(1, wallet.sessionCount)

        // Tick 20 seconds forward: still locked, countdown updates.
        nowMs += 20_000L
        chain.chainNowMs = nowMs
        holder.tick(nowMs)
        val stillLocked = assertIs<SignBlock.TimeLocked>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertEquals(30_000L, stillLocked.remainingMs)
        assertEquals("Unlocks in 0:30", stillLocked.message)

        // Step 3: Advance past the 60-second time lock and tick -> re-reads chain, runs execute simulation, unlocks hold.
        nowMs += 31_000L
        chain.chainNowMs = nowMs
        holder.tick(nowMs)
        advanceUntilIdle()

        val readyExecute = holder.state.value
        assertIs<SignPhase.Ready>(readyExecute.phase)
        assertEquals(SignFlowAction.Execute, readyExecute.action)
        assertTrue(readyExecute.executeCheckPassed)
        assertTrue(readyExecute.hold.enabled)
        assertEquals("Hold to execute", readyExecute.hold.label)

        // Complete execute hold -> opens wallet session #2 (1 tx).
        holder.onHoldElapsed(readyExecute.hold.durationMs)
        advanceUntilIdle()

        val executedState = holder.state.value
        val executedOutcome = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(executedState.phase).outcome)
        assertEquals("Executed", executedOutcome.resultWord)
        assertEquals(ProposalStatus.V_executed, executedOutcome.proposalAfter?.status)
        assertNull(executedOutcome.settlement) // Sync transfer proposal has no keeper settlement.
        assertEquals(2, executedState.walletSessionsCompleted)
        assertEquals(2, wallet.sessionCount)
        assertEquals(listOf(1, 1), wallet.payloadsPerSession)
    }

    // -------------------------------------------------------------------------
    // Acceptance 2: a wallet decline leaves the proposal unchanged
    // -------------------------------------------------------------------------
    @Test
    fun walletDeclineLeavesProposalUnchanged() = runTest {
        val nowMs = 1_700_000_010_000L
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            approved = mutableListOf(member1),
            chainNowMs = nowMs,
        )
        var shouldDecline = true
        chain.onSendSignedTransaction = {
            chain.approved.add(member2)
            chain.status = ProposalStatus.V_approved
            null
        }
        val (holder, wallet, _) = createHarness(
            chain = chain,
            nowMs = { nowMs },
            onSignTransactions = { release ->
                if (shouldDecline) throw WalletFailure.Declined()
                member2Pair.signTransaction(release.transaction())
            },
        )

        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val beforeProposal = assertNotNull(holder.state.value.proposal)
        assertEquals(ProposalStatus.V_active, beforeProposal.status)
        assertEquals(1, beforeProposal.approvedCount)

        holder.onHoldProgress(1.0f)
        advanceUntilIdle()

        val declinedState = holder.state.value
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(declinedState.phase).outcome)
        assertEquals("Not sent", failed.headline)
        assertEquals(SignRules.WALLET_DECLINED_MESSAGE, failed.message)
        assertTrue(failed.retryable)
        assertFalse(failed.unsettled)
        assertNull(failed.signature)
        assertEquals(0, chain.confirmCalls)
        // Proposal on chain and in UI state is unchanged.
        assertEquals(ProposalStatus.V_active, chain.status)
        assertEquals(listOf(member1), chain.approved)
        assertEquals(beforeProposal, declinedState.proposal)
        assertEquals(1, wallet.sessionCount)

        // User taps Try again and approves on the second attempt.
        shouldDecline = false
        holder.retry()
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals("Approved", confirmed.resultWord)
        assertEquals(ProposalStatus.V_approved, chain.status)
    }

    // -------------------------------------------------------------------------
    // Acceptance 3: an endpoint mismatch keeps hold-to-confirm locked
    // -------------------------------------------------------------------------
    @Test
    fun endpointMismatchKeepsHoldToConfirmLocked() = runTest {
        val nowMs = 1_700_000_010_000L
        val chain = MutableChainState(endpointMismatch = true, chainNowMs = nowMs)
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { nowMs })

        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()

        val blocked = holder.state.value
        val mismatch = assertIs<SignBlock.EndpointMismatch>(assertIs<SignPhase.Blocked>(blocked.phase).block)
        assertEquals("Endpoints disagree. Nothing to sign.", mismatch.message)
        assertFalse(blocked.hold.enabled)
        assertEquals(HoldUiPhase.Locked, blocked.hold.phase)
        assertEquals(0f, blocked.hold.progress)
        assertFalse(blocked.acknowledgement.required)

        // Cannot be acknowledged or forced through hold progress.
        holder.acknowledge(true)
        holder.onHoldStarted()
        holder.onHoldProgress(0.5f)
        holder.onHoldProgress(1.0f)
        holder.onHoldElapsed(10_000L)
        advanceUntilIdle()

        assertIs<SignBlock.EndpointMismatch>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertFalse(holder.state.value.hold.enabled)
        assertEquals(HoldUiPhase.Locked, holder.state.value.hold.phase)
        assertEquals(0f, holder.state.value.hold.progress)
        assertEquals(0, wallet.sessionCount)
    }

    // -------------------------------------------------------------------------
    // Acceptance 4: one transaction per wallet session (and no concurrent sessions)
    // -------------------------------------------------------------------------
    @Test
    fun enforcesOneTransactionPerWalletSessionAndBlocksConcurrentSessions() = runTest {
        val nowMs = 1_700_000_010_000L
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            timeLockSec = 60L,
            approved = mutableListOf(member1),
            chainNowMs = nowMs,
        )
        val walletGate = CompletableDeferred<Unit>()
        chain.onSendSignedTransaction = {
            chain.approved.add(member2)
            chain.status = ProposalStatus.V_approved
            null
        }
        val (holder, wallet, _) = createHarness(
            chain = chain,
            nowMs = { nowMs },
            onSignTransactions = { release ->
                walletGate.await()
                member2Pair.signTransaction(release.transaction())
            },
        )

        // ApproveAndExecute is forbidden whenever time lock > 0 (must use two separate sessions).
        holder.approveAndExecute(multisig, proposalIndex)
        advanceUntilIdle()
        val lockBlock = assertIs<SignBlock.ActionUnavailable>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertEquals(ActionUnavailableReason.NeedsTimeLockZero, lockBlock.reason)
        assertEquals(0, wallet.sessionCount)

        // Start Approve and suspend inside WalletBridge.
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)

        holder.onHoldProgress(1.0f)
        runCurrent()

        val inWallet = holder.state.value
        assertIs<SignPhase.Wallet>(inWallet.phase)
        assertTrue(inWallet.sessionActive)
        assertFalse(inWallet.dismissible)

        // Concurrent triggers while wallet session is open must be ignored.
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        holder.reject(multisig, proposalIndex)
        holder.execute(multisig, proposalIndex)
        holder.dismiss()
        runCurrent()

        assertIs<SignPhase.Wallet>(holder.state.value.phase)
        assertEquals(1, wallet.sessionCount)

        walletGate.complete(Unit)
        advanceUntilIdle()

        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals(1, wallet.sessionCount)
        assertEquals(listOf(1), wallet.payloadsPerSession)
        assertFalse(holder.state.value.sessionActive)
        assertTrue(holder.state.value.dismissible)

        // When time lock == 0 and approval meets threshold, approveAndExecute runs in one session with one tx.
        chain.status = ProposalStatus.V_active
        chain.timeLockSec = 0L
        chain.approved = mutableListOf(member1)
        holder.approveAndExecute(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        assertTrue(holder.state.value.executeCheckPassed)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals(2, wallet.sessionCount)
        assertEquals(listOf(1, 1), wallet.payloadsPerSession)
    }

    // -------------------------------------------------------------------------
    // Acceptance 5: the execute simulation as a gate
    // -------------------------------------------------------------------------
    @Test
    fun executeSimulationFailureGatesExecuteAndCannotBeAcknowledged() = runTest {
        val nowMs = 1_700_000_100_000L
        val chain = MutableChainState(
            status = ProposalStatus.V_approved,
            statusAtMs = 1_700_000_000_000L,
            timeLockSec = 60L,
            approved = mutableListOf(member1, member2),
            chainNowMs = nowMs,
            executeSimulation = SimulationCheck(
                scope = SimulationCheckScope.V_execute,
                verdict = SimulationCheckVerdict.V_contradicted,
                reason = SimReason.V_notFilledYet,
                error = "{\"InstructionError\":[1,{\"Custom\":6015}]}",
                diffs = emptyList(),
            ),
        )
        chain.onSendSignedTransaction = {
            chain.status = ProposalStatus.V_executed
            null
        }
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { nowMs })

        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()

        val blocked = holder.state.value
        val execBlock = assertIs<SignBlock.ExecuteCheckFailed>(assertIs<SignPhase.Blocked>(blocked.phase).block)
        assertEquals(SimReason.V_notFilledYet, execBlock.reason)
        assertEquals("Execute check failed. Nothing to sign.", execBlock.message)
        assertFalse(blocked.executeCheckPassed)
        assertFalse(blocked.hold.enabled)
        assertEquals(HoldUiPhase.Locked, blocked.hold.phase)

        // Cannot acknowledge or force hold past a failed execute check.
        holder.acknowledge(true)
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(0, wallet.sessionCount)

        // Once the execute simulation passes, retry unlocks hold-to-execute.
        chain.executeSimulation = SimulationCheck(
            scope = SimulationCheckScope.V_execute,
            verdict = SimulationCheckVerdict.V_confirmed,
            unitsConsumed = 142_000L,
            diffs = emptyList(),
        )
        holder.retry()
        advanceUntilIdle()

        val ready = holder.state.value
        assertIs<SignPhase.Ready>(ready.phase)
        assertTrue(ready.executeCheckPassed)
        assertTrue(ready.hold.enabled)
        assertEquals(SimulationCheckVerdict.V_confirmed, ready.proposal?.executeCheck?.verdict)

        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals(1, wallet.sessionCount)
    }

    // -------------------------------------------------------------------------
    // Acceptance 6: keeper settlement state (pending -> filled, refunded, failed)
    // -------------------------------------------------------------------------
    @Test
    fun keeperSettlementTransitionsPendingToFilledAndRefundedAndFailed() = runTest {
        var nowMs = 1_700_000_100_000L
        val positionPda = Address(Base58.encode(ByteArray(32) { 21 }))
        val requestPda = Address(Base58.encode(ByteArray(32) { 22 }))
        val fillSig = Sig(Base58.encode(ByteArray(64) { 33 }))
        val refundSig = Sig(Base58.encode(ByteArray(64) { 44 }))
        val jupiterOpenAction = DecodedActionPerpOpen(
            venue = VenueId.V_jupiter,
            market = "SOL-PERP",
            side = Side.V_short,
            sizeBase = Exact("1.00"),
            sizeUsd = Exact("130.00"),
            collateral = DecodedActionPerpOpenCollateral(
                asset = AssetRef(AssetMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "USDC", 6L),
                amount = Exact("26.00"),
            ),
            limitPrice = Exact("129.00"),
            settle = SettleMode.V_keeper,
            account = positionPda,
        )

        val responses = ArrayDeque<Settlement>(
            listOf(
                SettlementPending(request = requestPda, expiresAt = nowMs + 45_000L),
                SettlementFilled(fillSig = fillSig),
            ),
        )
        var baselineCaptured = false
        val tracker = object : SettlementTracker {
            override suspend fun captureBaseline(snapshot: VerifiedProposalSnapshot): SettlementBaseline {
                baselineCaptured = true
                return SettlementBaseline(
                    slot = snapshot.slot,
                    position = positionPda,
                    existed = false,
                    owner = null,
                    sizeUsdRaw = BigInteger.ZERO,
                    updatedAtSec = null,
                )
            }

            override suspend fun checkSettlement(
                snapshot: VerifiedProposalSnapshot,
                executeSignature: Sig,
                executeSlot: Long,
                baseline: SettlementBaseline?,
                nowMs: Long,
            ): Settlement = responses.removeFirstOrNull() ?: SettlementFilled(fillSig = fillSig)
        }

        val chain = MutableChainState(
            status = ProposalStatus.V_approved,
            statusAtMs = 1_700_000_000_000L,
            timeLockSec = 60L,
            approved = mutableListOf(member1, member2),
            actions = listOf(jupiterOpenAction),
            chainNowMs = nowMs,
        )
        chain.onSendSignedTransaction = {
            chain.status = ProposalStatus.V_executed
            null
        }
        val (holder, _, _) = createHarness(chain = chain, nowMs = { nowMs }, settlementTracker = tracker)

        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        assertTrue(holder.state.value.proposal?.settlesByKeeper == true)

        holder.onHoldProgress(1.0f)
        runCurrent()

        assertTrue(baselineCaptured)
        val pendingSettlement = assertNotNull(holder.state.value.settlement)
        assertIs<SettlementPending>(pendingSettlement.settlement)
        assertTrue(pendingSettlement.polling)
        assertEquals(45_000L, pendingSettlement.expiresInMs)
        assertEquals(3, pendingSettlement.steps.size)
        assertEquals(SettlementStepStatus.Done, pendingSettlement.steps[0].status)
        assertEquals("Request sent", pendingSettlement.steps[0].label)
        assertEquals(SettlementStepStatus.Active, pendingSettlement.steps[1].status)
        assertEquals("expires in 0:45", pendingSettlement.steps[1].trailing)
        assertEquals(SettlementStepStatus.Todo, pendingSettlement.steps[2].status)

        // Tick updates settlement expiry countdown cleanly.
        nowMs += 500L
        holder.tick(nowMs)
        assertEquals(44_500L, holder.state.value.settlement?.expiresInMs)

        // Next poll resolves to Filled and stops polling.
        advanceTimeBy(1_000L)
        runCurrent()
        val filledSettlement = assertNotNull(holder.state.value.settlement)
        assertIs<SettlementFilled>(filledSettlement.settlement)
        assertFalse(filledSettlement.polling)
        assertEquals(SettlementStepStatus.Done, filledSettlement.steps[1].status)
        assertEquals(SettlementStepStatus.Done, filledSettlement.steps[2].status)
        assertEquals("Filled", filledSettlement.steps[2].label)
        assertTrue(filledSettlement.steps[2].detail!!.contains(SignRules.shortAddress(fillSig.value)))

        // Refund path: Pending -> RefundPending -> Refunded.
        chain.status = ProposalStatus.V_approved
        responses.addAll(
            listOf(
                SettlementPending(request = requestPda, expiresAt = nowMs + 1_000L),
                SettlementRefundPending(request = requestPda),
                SettlementRefunded(reason = "Keeper expired request", refundSig = refundSig),
            ),
        )
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        holder.onHoldProgress(1.0f)
        runCurrent()
        assertIs<SettlementPending>(holder.state.value.settlement?.settlement)

        advanceTimeBy(1_000L)
        runCurrent()
        val refundPending = assertNotNull(holder.state.value.settlement)
        assertIs<SettlementRefundPending>(refundPending.settlement)
        assertEquals("Refund pending", refundPending.steps[2].label)
        assertEquals(SettlementStepStatus.Active, refundPending.steps[2].status)
        assertTrue(refundPending.polling)

        advanceTimeBy(1_000L)
        runCurrent()
        val refunded = assertNotNull(holder.state.value.settlement)
        assertIs<SettlementRefunded>(refunded.settlement)
        assertEquals("Refunded", refunded.steps[2].label)
        assertEquals(SettlementStepStatus.Done, refunded.steps[2].status)
        assertFalse(refunded.polling)

        // Retryable failure exposes canRetryExecute = true.
        chain.status = ProposalStatus.V_approved
        responses.add(SettlementFailed(code = "SETTLEMENT_ENDPOINT_MISMATCH", retryable = true))
        responses.add(SettlementFailed(code = "INVALID_ACTION", retryable = false))
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        holder.onHoldProgress(1.0f)
        runCurrent()
        val retryableFailure = assertNotNull(holder.state.value.settlement)
        assertIs<SettlementFailed>(retryableFailure.settlement)
        assertTrue(retryableFailure.canRetryExecute)
        assertEquals(SettlementStepStatus.Stop, retryableFailure.steps[2].status)

        holder.refreshSettlement()
        advanceUntilIdle()
        val terminalFailure = assertNotNull(holder.state.value.settlement)
        assertFalse(terminalFailure.canRetryExecute)
        assertFalse(terminalFailure.polling)
    }

    // -------------------------------------------------------------------------
    // Reject, cancel, acknowledgement gate, hold cancellation and freshness check
    // -------------------------------------------------------------------------
    @Test
    fun rejectCancelAndAcknowledgementGateRules() = runTest {
        val nowMs = 1_700_000_010_000L
        val dangerFlag = RiskFlag(
            code = RiskCode.V_TOKEN_DELEGATE_OR_CLOSE,
            severity = Severity.V_danger,
            enforcement = RiskFlagEnforcement.V_advisory,
            evidence = mapOf("programId" to Programs.TOKEN),
        )
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            approved = mutableListOf(member1),
            flags = listOf(dangerFlag),
            chainNowMs = nowMs,
        )
        val (holder, wallet, _) = createHarness(
            chain = chain,
            nowMs = { nowMs },
        )

        // Approve on flagged proposal requires acknowledgement and long hold.
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val flagged = holder.state.value
        assertIs<SignPhase.Ready>(flagged.phase)
        assertTrue(flagged.acknowledgement.required)
        assertFalse(flagged.acknowledgement.acknowledged)
        assertFalse(flagged.hold.enabled)
        assertTrue(flagged.hold.longHold)
        assertTrue(flagged.hold.danger)
        assertEquals(SignRules.HOLD_DURATION_LONG_MS, flagged.hold.durationMs)
        assertEquals("Hold to approve anyway", flagged.hold.label)

        // Holding before acknowledging is a no-op.
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(0, wallet.sessionCount)

        // Acknowledge enables hold; partial hold + early release resets to 0.
        holder.acknowledge(true)
        assertTrue(holder.state.value.hold.enabled)
        holder.onHoldProgress(0.6f)
        assertEquals(HoldUiPhase.Holding, holder.state.value.hold.phase)
        holder.onHoldCancelled()
        assertEquals(HoldUiPhase.Idle, holder.state.value.hold.phase)
        assertEquals(0f, holder.state.value.hold.progress)
        assertEquals(0, wallet.sessionCount)

        // Unchecking acknowledgement re-locks hold.
        holder.acknowledge(false)
        assertFalse(holder.state.value.hold.enabled)

        // Reject never requires acknowledgement even on a flagged proposal, and uses long danger hold.
        holder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        val rejectReady = holder.state.value
        assertIs<SignPhase.Ready>(rejectReady.phase)
        assertFalse(rejectReady.acknowledgement.required)
        assertTrue(rejectReady.hold.enabled)
        assertTrue(rejectReady.hold.longHold)
        assertTrue(rejectReady.hold.danger)
        assertEquals("Hold to reject", rejectReady.hold.label)

        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val rejectedOutcome = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals("Rejection vote recorded", rejectedOutcome.resultWord)

        // Cancel works on Approved proposals (proposal_cancel_v2) without acknowledgement.
        chain.status = ProposalStatus.V_approved
        holder.cancel(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        assertFalse(holder.state.value.acknowledgement.required)
        assertEquals("Hold to cancel", holder.state.value.hold.label)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val cancelledOutcome = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals("Cancellation vote recorded", cancelledOutcome.resultWord)
        assertEquals(2, wallet.sessionCount)
    }

    @Test
    fun stalePreparedTransactionRereadsAndStopsWalletIfProposalChanged() = runTest {
        var nowMs = 1_700_000_010_000L
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            approved = mutableListOf(member1),
            chainNowMs = nowMs,
        )
        val (holder, wallet, _) = createHarness(
            chain = chain,
            nowMs = { nowMs },
        )

        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)

        // Age past PREPARED_FRESH_MS (20s) and mutate proposal warnings on chain.
        nowMs += SignRules.PREPARED_FRESH_MS + 5_000L
        chain.chainNowMs = nowMs
        chain.flags = listOf(
            RiskFlag(
                code = RiskCode.V_TOKEN_DELEGATE_OR_CLOSE,
                severity = Severity.V_danger,
                enforcement = RiskFlagEnforcement.V_advisory,
                evidence = mapOf("reason" to "changed"),
            ),
        )

        holder.onHoldProgress(1.0f)
        advanceUntilIdle()

        // Wallet stayed closed; state returned to Ready(changed = true) with acknowledgement required.
        assertEquals(0, wallet.sessionCount)
        val changed = assertIs<SignPhase.Ready>(holder.state.value.phase)
        assertTrue(changed.changed)
        assertTrue(holder.state.value.acknowledgement.required)
        assertFalse(holder.state.value.acknowledgement.acknowledged)
        assertFalse(holder.state.value.hold.enabled)
    }

    @Test
    fun nonVoterNotConnectedAndUnsettledWalletOutcomes() = runTest {
        val nowMs = 1_700_000_010_000L
        val chain = MutableChainState(
            voters = listOf(member1),
            executors = listOf(member1),
            chainNowMs = nowMs,
        )
        // Not connected -> Blocked(NotConnected).
        val (disconnected, wallet0, _) = createHarness(
            chain = chain,
            store = MemoryAuthorizationStore(),
            nowMs = { nowMs },
        )
        disconnected.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertEquals(SignBlock.NotConnected, assertIs<SignPhase.Blocked>(disconnected.state.value.phase).block)
        assertEquals(0, wallet0.sessionCount)

        // Connected but not a voter -> Blocked(NotVoter).
        val (nonVoter, wallet1, _) = createHarness(chain = chain, nowMs = { nowMs })
        nonVoter.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val block = assertIs<SignBlock.ActionUnavailable>(assertIs<SignPhase.Blocked>(nonVoter.state.value.phase).block)
        assertEquals(ActionUnavailableReason.NotVoter, block.reason)
        assertEquals(0, wallet1.sessionCount)

        // Wallet fails after receiving the request -> Unsettled warning advises chain re-read.
        chain.voters = listOf(member1, member2)
        val (unsettledHolder, _, _) = createHarness(
            chain = chain,
            capabilities = defaultCaps,
            nowMs = { nowMs },
            onSignAndSend = { throw WalletFailure.NotSubmitted("RPC dropped submission") },
        )
        unsettledHolder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        unsettledHolder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(unsettledHolder.state.value.phase).outcome)
        assertEquals("Check proposal", failed.headline)
        assertTrue(failed.unsettled)

        // Dismiss works from Result and resets cleanly to Idle.
        unsettledHolder.dismiss()
        assertIs<SignPhase.Idle>(unsettledHolder.state.value.phase)
    }

    @Test
    fun unknownInstructionHardBlocksApproveExecuteAndApproveAndExecuteButAllowsDefensiveVotes() = runTest {
        val nowMs = 1_700_000_100_000L
        val unknownAction = DecodedActionUnknown(
            programId = Address(Programs.SYSTEM),
            accounts = listOf(
                IxKey(Address(Base58.encode(ByteArray(32) { 76 })), isSigner = false, isWritable = true),
                IxKey(vault0, isSigner = true, isWritable = false),
            ),
            dataHex = "07000000" + "4d".repeat(32),
        )
        val unknownFlag = RiskFlag(
            code = RiskCode.V_UNKNOWN_PROGRAM,
            severity = Severity.V_danger,
            enforcement = RiskFlagEnforcement.V_advisory,
            evidence = mapOf("programId" to Programs.SYSTEM, "reason" to "unsupportedOrMalformedInstruction"),
        )
        val chain = MutableChainState(
            status = ProposalStatus.V_active,
            statusAtMs = 1_700_000_000_000L,
            timeLockSec = 0L,
            threshold = 2L,
            approved = mutableListOf(member1),
            actions = listOf(unknownAction),
            flags = listOf(unknownFlag),
            chainNowMs = nowMs,
        )
        val (holder, wallet, gateway) = createHarness(chain = chain, nowMs = { nowMs })

        // Approve is hard-blocked, raw action stays visible for inspection, acknowledgement cannot unlock.
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val approveBlocked = holder.state.value
        assertIs<SignBlock.IncompleteDecode>(assertIs<SignPhase.Blocked>(approveBlocked.phase).block)
        assertIs<DecodedActionUnknown>(approveBlocked.proposal?.actions?.single()?.action)
        assertFalse(approveBlocked.acknowledgement.required)
        assertFalse(approveBlocked.hold.enabled)
        holder.acknowledge(true)
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(0, wallet.sessionCount)

        // ApproveAndExecute is also hard-blocked even with time lock 0 and final approval.
        holder.approveAndExecute(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignBlock.IncompleteDecode>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertEquals(0, wallet.sessionCount)

        // Execute is hard-blocked even when approved with elapsed time lock and confirmed execute simulation.
        chain.status = ProposalStatus.V_approved
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignBlock.IncompleteDecode>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertEquals(0, wallet.sessionCount)

        // Defense-in-depth: SubmitSignedActionUseCase refuses a manually assembled unknown context without opening wallet.
        val evidenceStore = VerifiedEvidenceStore()
        val verifier = SignTransactionVerifier(evidenceStore)
        val bridge = WalletBridge(wallet, verifier, connectedStore())
        val prepare = PrepareSignUseCase(gateway, verifier, evidenceStore, { nowMs })
        val submit = SubmitSignedActionUseCase(bridge, gateway, prepare, nowMsProvider = { nowMs })
        val snapshot = chain.snapshot(nowMs)
        val manualPrepared = assertIs<BuildTransactionResult.Prepared>(
            gateway.prepareTransaction(SignFlowAction.Execute, snapshot, member2),
        )
        val manualContext = PreparedSignContext(
            action = SignFlowAction.Execute,
            snapshot = snapshot,
            preparedTx = manualPrepared.preparedTx,
            intent = SignIntentFactory.intentFor(SignFlowAction.Execute, snapshot),
            executeCheck = manualPrepared.executeCheck,
            preparedAtLocalMs = nowMs,
        )
        val submitBlocked = assertIs<SubmitSignOutcome.Blocked>(submit.execute(manualContext, member2) {})
        assertIs<SignBlock.IncompleteDecode>(submitBlocked.block)
        assertEquals(0, wallet.sessionCount)

        // Defensive votes (Cancel on approved, Reject on active) remain available.
        holder.cancel(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals("Cancellation vote recorded", assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome).resultWord)

        chain.status = ProposalStatus.V_active
        holder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals("Rejection vote recorded", assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome).resultWord)
        assertEquals(2, wallet.sessionCount)
    }

    @Test
    fun signAndSendUnrelatedSignatureNeverConfirmsAndSignOnlyVerifiesBeforeSend() = runTest {
        val nowMs = 1_700_000_010_000L
        val unrelatedSig = member2Pair.sign("different confirmed tx message".toByteArray())
        val chain1 = MutableChainState(chainNowMs = nowMs)
        val badSendStore = connectedStore(capabilities = defaultCaps)
        val (badSendHolder, _, _) = createHarness(
            chain = chain1,
            capabilities = defaultCaps,
            store = badSendStore,
            nowMs = { nowMs },
            onSignAndSend = { unrelatedSig },
        )
        badSendHolder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        badSendHolder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(badSendHolder.state.value.phase).outcome)
        assertEquals("Check proposal", failed.headline)
        assertTrue(failed.unsettled)
        assertFalse(failed.retryable)
        assertNull(badSendStore.load())
        assertNull(badSendHolder.state.value.signer)
        assertEquals(0, chain1.confirmCalls)

        // SignOnly with valid Ed25519 signature sends through gateway and confirms.
        val chain2 = MutableChainState(chainNowMs = nowMs)
        val (goodSignOnly, _, _) = createHarness(
            chain = chain2,
            capabilities = signOnlyCaps,
            signRoute = SignRoute.SignOnly,
            nowMs = { nowMs },
        )
        goodSignOnly.approve(multisig, proposalIndex)
        advanceUntilIdle()
        goodSignOnly.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(goodSignOnly.state.value.phase).outcome)
        assertEquals(1, chain2.sendCalls)
        assertEquals(1, chain2.confirmCalls)

        // SignOnly with bogus or wrong-key signature ends with nothing sent.
        val wrongKey = WalletTestData.keyPair(299)
        for (tamper in listOf<(ByteArray) -> ByteArray>(
            { bytes -> bytes.copyOf().also { for (i in 1..64) it[i] = 1 } },
            { bytes -> wrongKey.signTransaction(bytes, slot = 0) },
            { bytes -> member2Pair.signTransaction(bytes, slot = 0).also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 1).toByte() } },
        )) {
            val chainBad = MutableChainState(chainNowMs = nowMs)
            val (badSignOnly, _, _) = createHarness(
                chain = chainBad,
                capabilities = signOnlyCaps,
                signRoute = SignRoute.SignOnly,
                nowMs = { nowMs },
                onSignTransactions = { release -> tamper(release.transaction()) },
            )
            badSignOnly.approve(multisig, proposalIndex)
            advanceUntilIdle()
            badSignOnly.onHoldProgress(1.0f)
            advanceUntilIdle()
            val out = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(badSignOnly.state.value.phase).outcome)
            assertEquals("Not sent", out.headline)
            assertEquals(0, chainBad.sendCalls)
            assertEquals(0, chainBad.confirmCalls)
        }
    }

    /**
     * Ruling a / AND-02 residual. Approve, Execute and ApproveAndExecute never fall back to
     * SignAndSend when the live wallet session lacks solana:signTransactions.
     */
    @Test
    fun approveNeverFallsBackToWalletBroadcastWhenSignOnlyIsMissing() = runTest {
        val chain = MutableChainState() // active, member1 approved, threshold 2, plain transfer
        val nowMs = chain.chainNowMs
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = defaultCaps, // signTransactions = false
            nowMs = { nowMs },
            signRoute = null, // the production (live) default
        )
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(0, wallet.signedTransactions.size)
    }

    /**
     * AND-06. Once the wallet returns a verified signature on SignOnly, broadcasting runs in
     * SignPhase.Sending and an ambiguous send failure stays unsettled with the signature carried.
     */
    @Test
    fun appBroadcastWindowIsSendingAndAmbiguousFailureIsUnsettled() = runTest {
        val chain = MutableChainState()
        chain.sendResult = SendResult.Failure("timeout after the request was written")
        val nowMs = chain.chainNowMs
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = defaultCaps.copy(signTransactions = true),
            nowMs = { nowMs },
            signRoute = null,
        )
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertEquals(1, wallet.signedTransactions.size)
        assertEquals(1, chain.sendCalls)
        val failed = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertTrue(failed.unsettled)
        assertNotNull(failed.signature)
    }

    @Test
    fun and02RefusesApproveExecuteAndApproveAndExecuteFromLiveCapabilitiesAndAllowsDefensiveSignAndSend() = runTest {
        val nowMs = 1_700_000_100_000L

        // 1. Saved wallet settings say signTransactions=true, but LIVE wallet session reports false.
        // Approve, Execute and ApproveAndExecute are all refused with SignBlock.WalletCannotSignOnly
        // BEFORE anything is handed to the wallet (signedTransactions.size == 0).
        for (action in listOf(SignFlowAction.Approve, SignFlowAction.Execute, SignFlowAction.ApproveAndExecute)) {
            val chain = MutableChainState(
                status = if (action == SignFlowAction.Execute) ProposalStatus.V_approved else ProposalStatus.V_active,
                statusAtMs = 1_700_000_000_000L,
                timeLockSec = 0L,
                threshold = 2L,
                approved = if (action == SignFlowAction.Execute) mutableListOf(member1, member2) else mutableListOf(member1),
                chainNowMs = nowMs,
            )
            val (holder, wallet, _) = createHarness(
                chain = chain,
                capabilities = defaultCaps, // live = false
                savedCapabilities = signOnlyCaps, // saved = true (must be ignored!)
                nowMs = { nowMs },
                signRoute = SignRoute.SignAndSend, // even an explicit SignAndSend cannot bypass ruling a
            )
            holder.selectAction(multisig, proposalIndex, action)
            advanceUntilIdle()
            assertIs<SignPhase.Ready>(holder.state.value.phase)
            holder.onHoldStarted()
            holder.onHoldProgress(1.0f)
            advanceUntilIdle()

            assertEquals(1, wallet.sessionCount, "Live capabilities must be queried in session for $action")
            assertEquals(0, wallet.signedTransactions.size, "Nothing may be handed to wallet for $action")
            assertEquals(0, chain.sendCalls)
            val blocked = assertIs<SignBlock.WalletCannotSignOnly>(
                assertIs<SignPhase.Blocked>(holder.state.value.phase).block,
            )
            assertEquals(SignRules.WALLET_CANNOT_SIGN_ONLY_MESSAGE, blocked.message)
            assertFalse(blocked.message.contains("->") || blocked.message.contains("→"))
            assertFalse(blocked.message.contains("·") || blocked.message.contains("•"))
            assertFalse(holder.state.value.hold.enabled)
            holder.acknowledge(true)
            holder.onHoldProgress(1.0f)
            advanceUntilIdle()
            assertEquals(0, wallet.signedTransactions.size)
        }

        // 2. Saved wallet settings say signTransactions=false, but LIVE wallet session reports true.
        // Approve, Execute and ApproveAndExecute all succeed via signTransactions (never signAndSend).
        for (action in listOf(SignFlowAction.Approve, SignFlowAction.Execute, SignFlowAction.ApproveAndExecute)) {
            val chain = MutableChainState(
                status = if (action == SignFlowAction.Execute) ProposalStatus.V_approved else ProposalStatus.V_active,
                statusAtMs = 1_700_000_000_000L,
                timeLockSec = 0L,
                threshold = 2L,
                approved = if (action == SignFlowAction.Execute) mutableListOf(member1, member2) else mutableListOf(member1),
                chainNowMs = nowMs,
            )
            val (holder, wallet, _) = createHarness(
                chain = chain,
                capabilities = signOnlyCaps, // live = true
                savedCapabilities = defaultCaps, // saved = false (must be ignored!)
                nowMs = { nowMs },
                signRoute = null,
            )
            holder.selectAction(multisig, proposalIndex, action)
            advanceUntilIdle()
            holder.onHoldProgress(1.0f)
            advanceUntilIdle()
            assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
            assertEquals(1, wallet.signTransactionCalls.size)
            assertEquals(0, wallet.signAndSendCalls.size)
            assertEquals(1, chain.sendCalls)
        }

        // 3. Reject and Cancel keep live-negotiated SignAndSend fallback when live session omits signTransactions.
        val rejectChain = MutableChainState(status = ProposalStatus.V_active, chainNowMs = nowMs)
        val (rejectHolder, rejectWallet, _) = createHarness(
            chain = rejectChain,
            capabilities = defaultCaps, // live = false
            savedCapabilities = signOnlyCaps, // saved = true
            nowMs = { nowMs },
            signRoute = null,
        )
        rejectHolder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        rejectHolder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(rejectHolder.state.value.phase).outcome)
        assertEquals(1, rejectWallet.signAndSendCalls.size)
        assertEquals(0, rejectWallet.signTransactionCalls.size)

        val cancelChain = MutableChainState(status = ProposalStatus.V_approved, chainNowMs = nowMs)
        val (cancelHolder, cancelWallet, _) = createHarness(
            chain = cancelChain,
            capabilities = defaultCaps, // live = false
            savedCapabilities = signOnlyCaps, // saved = true
            nowMs = { nowMs },
            signRoute = null,
        )
        cancelHolder.cancel(multisig, proposalIndex)
        advanceUntilIdle()
        cancelHolder.onHoldProgress(1.0f)
        advanceUntilIdle()
        assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(cancelHolder.state.value.phase).outcome)
        assertEquals(1, cancelWallet.signAndSendCalls.size)
        assertEquals(0, cancelWallet.signTransactionCalls.size)
    }

    @Test
    fun and06BackAndTimeoutDuringBroadcastNeverBecomeNotSentAndBlockSecondWalletSession() = runTest {
        val nowMs = 1_700_000_010_000L
        val sendGate = CompletableDeferred<SendResult>()
        val chain = MutableChainState(chainNowMs = nowMs)
        chain.onSendSignedTransaction = { sendGate.await() }
        val pendingStore = PendingSubmissionStore.inMemory()
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = pendingStore,
            nowMs = { nowMs },
            signRoute = null,
        )

        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        holder.onHoldProgress(1.0f)
        runCurrent()

        // While sendSignedTransaction is still in flight, phase is already Sending(sig) and persisted.
        val sending = assertIs<SignPhase.Sending>(holder.state.value.phase)
        assertTrue(holder.state.value.sessionActive)
        assertFalse(holder.state.value.dismissible)
        val expectedSig = sending.signature
        assertEquals(expectedSig, pendingStore.load(multisig, proposalIndex, SignFlowAction.Approve, member2)?.signature)
        assertEquals(1, wallet.sessionCount)

        // Pressing Back (retry), dismiss, re-selecting action or holding during broadcast are ALL ignored.
        holder.retry()
        holder.dismiss()
        holder.approve(multisig, proposalIndex)
        holder.onHoldStarted()
        holder.onHoldProgress(1.0f)
        runCurrent()
        assertEquals(sending, holder.state.value.phase)
        assertEquals(1, wallet.sessionCount)

        // Broadcast times out -> NEVER "Not sent"; unsettled Unknown with the signature carried.
        sendGate.complete(SendResult.Failure("socket read timed out"))
        advanceUntilIdle()
        val unsettled = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertEquals("Check proposal", unsettled.headline)
        assertTrue(unsettled.unsettled)
        assertEquals(expectedSig, unsettled.signature)
        assertEquals(PendingSendOutcome.Unknown, unsettled.pendingOutcome)
        assertNotNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Approve, member2))

        // Asking again while status is still Unknown checks both endpoints and NEVER starts a second wallet session.
        chain.signatureCheckResult = SignatureCheckResult.Unknown("Not yet confirmed on both endpoints")
        holder.retry()
        advanceUntilIdle()
        val stillUnknown = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertTrue(stillUnknown.unsettled)
        assertEquals(expectedSig, stillUnknown.signature)
        assertEquals(PendingSendOutcome.Unknown, stillUnknown.pendingOutcome)
        assertEquals(1, wallet.sessionCount)
        assertEquals(1, chain.signatureCheckCalls)

        // Dismissing and reopening Approve (or ApproveAndExecute) STILL blocks any second wallet session.
        holder.dismiss()
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertTrue(
            assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome).unsettled,
        )
        assertEquals(1, wallet.sessionCount)

        // Once both endpoints report Landed, asking again clears pending and transitions to Confirmed without a wallet session.
        chain.approved.add(member2)
        chain.status = ProposalStatus.V_approved
        chain.signatureCheckResult = SignatureCheckResult.Landed(
            SignatureStatus(
                signature = expectedSig,
                slot = 318_000_055L,
                confirmationStatus = Commitment.V_confirmed,
                err = null,
            ),
        )
        holder.retry()
        advanceUntilIdle()
        val confirmed = assertIs<SignResultOutcome.Confirmed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertEquals("Approved", confirmed.resultWord)
        assertEquals(expectedSig, confirmed.signature)
        assertEquals(1, wallet.sessionCount)
        assertNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Approve, member2))
    }

    @Test
    fun and06ExpiredByBlockHeightAndOnChainFailureDecidePendingAndUnlockRetry() = runTest {
        val nowMs = 1_700_000_010_000L
        val chain = MutableChainState(chainNowMs = nowMs)
        chain.confirmResult = ConfirmResult.TimedOut
        val pendingStore = PendingSubmissionStore.inMemory()
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = pendingStore,
            nowMs = { nowMs },
            signRoute = null,
        )

        // 1. Confirmation timeout leaves pending persisted and unsettled (not "Not sent").
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val timedOut = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertEquals("Check proposal", timedOut.headline)
        assertTrue(timedOut.unsettled)
        assertEquals(PendingSendOutcome.Unknown, timedOut.pendingOutcome)
        val firstSig = assertNotNull(timedOut.signature)
        assertEquals(1, wallet.sessionCount)

        // 2. Both endpoints report Expired past lastValidBlockHeight -> pending cleared, new wallet session unlocked.
        chain.signatureCheckResult = SignatureCheckResult.Expired(400_000_001L, 400_000_002L)
        holder.retry()
        advanceUntilIdle()
        val expired = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertEquals("Expired", expired.headline)
        assertFalse(expired.unsettled)
        assertTrue(expired.retryable)
        assertEquals(firstSig, expired.signature)
        assertEquals(PendingSendOutcome.Expired, expired.pendingOutcome)
        assertNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Approve, member2))
        assertEquals(1, wallet.sessionCount)

        // Now retry prepares Ready and allows a second wallet session that fails on chain.
        chain.signatureCheckResult = null
        chain.confirmResult = ConfirmResult.Failed(
            SignRules.NETWORK_REFUSED_MESSAGE,
            SignatureStatus(
                signature = firstSig,
                slot = 318_000_090L,
                confirmationStatus = Commitment.V_confirmed,
                err = "{\"InstructionError\":[0,{\"Custom\":6001}]}",
            ),
        )
        holder.retry()
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val onChainFail = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertEquals("Failed", onChainFail.headline)
        assertFalse(onChainFail.unsettled)
        assertEquals(PendingSendOutcome.FailedOnChain, onChainFail.pendingOutcome)
        assertNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Approve, member2))
        assertEquals(2, wallet.sessionCount)
    }

    @Test
    fun and06PendingSendingStateSurvivesProcessDeathAndBlocksSecondWalletSession() = runTest {
        val nowMs = 1_700_000_010_000L
        val sharedKv = InMemoryLinkStore()
        val chain = MutableChainState(chainNowMs = nowMs)
        chain.sendResult = SendResult.Failure("connection reset after write")

        // Process 1: wallet signs Approve, broadcast fails ambiguously -> persisted in sharedKv.
        val (holder1, wallet1, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
            nowMs = { nowMs },
            signRoute = null,
        )
        holder1.approve(multisig, proposalIndex)
        advanceUntilIdle()
        holder1.onHoldProgress(1.0f)
        advanceUntilIdle()
        val sig1 = assertNotNull(
            assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder1.state.value.phase).outcome).signature,
        )
        assertEquals(1, wallet1.sessionCount)

        // Process death: discard holder1 completely; construct fresh holder2 over the same persistent store.
        chain.signatureCheckResult = SignatureCheckResult.Unknown("still propagating")
        val (holder2, wallet2, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = PendingSubmissionStore.fromKeyValue(sharedKv),
            nowMs = { nowMs },
            signRoute = null,
        )
        holder2.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val restoredUnknown = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder2.state.value.phase).outcome,
        )
        assertTrue(restoredUnknown.unsettled)
        assertEquals(sig1, restoredUnknown.signature)
        assertEquals(PendingSendOutcome.Unknown, restoredUnknown.pendingOutcome)
        assertEquals(0, wallet2.sessionCount)

        // Once both endpoints decide Landed after restart, holder2 confirms sig1 with zero new wallet sessions.
        chain.approved.add(member2)
        chain.status = ProposalStatus.V_approved
        chain.signatureCheckResult = SignatureCheckResult.Landed(
            SignatureStatus(
                signature = sig1,
                slot = 318_000_077L,
                confirmationStatus = Commitment.V_finalized,
                err = null,
            ),
        )
        holder2.retry()
        advanceUntilIdle()
        val restoredConfirmed = assertIs<SignResultOutcome.Confirmed>(
            assertIs<SignPhase.Result>(holder2.state.value.phase).outcome,
        )
        assertEquals("Approved", restoredConfirmed.resultWord)
        assertEquals(sig1, restoredConfirmed.signature)
        assertEquals(0, wallet2.sessionCount)
        assertNull(PendingSubmissionStore.fromKeyValue(sharedKv).load(multisig, proposalIndex, SignFlowAction.Approve, member2))
    }

    @Test
    fun and08And09CrossMemberExecutionReconcilesWithoutFalseAttributionAndStaleAsymmetricFailsClosedOnMismatch() = runTest {
        val nowMs = 1_700_000_010_000L
        val otherMultisig = Address(Base58.encode(ByteArray(32) { (it + 55).toByte() }))
        val otherMemberSig = Sig(Base58.encode(ByteArray(64) { (it + 71).toByte() }))
        val pendingStore = PendingSubmissionStore.inMemory()
        val chain = MutableChainState(
            status = ProposalStatus.V_approved,
            statusAtMs = nowMs - 60_000L,
            approved = mutableListOf(member1, member2),
            timeLockSec = 0L,
            chainNowMs = nowMs,
        )
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = pendingStore,
            nowMs = { nowMs },
        )

        // 1. Member 1 has an in-flight Execute on this squadron; Member 2 opens Execute -> reconciled as Unknown,
        // no wallet session opened, and action stays Execute (even if Member 1 submitted ApproveAndExecute).
        pendingStore.save(
            PendingSubmission(
                multisig = multisig,
                index = proposalIndex,
                action = SignFlowAction.ApproveAndExecute,
                signer = member1,
                signature = otherMemberSig,
                lastValidBlockHeight = 295_000_150L,
                recordedAtMs = nowMs - 1_000L,
            ),
        )
        chain.signatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        val unknown = assertIs<SignResultOutcome.Failed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertTrue(unknown.unsettled)
        assertEquals(SignFlowAction.Execute, holder.state.value.action)
        assertEquals(0, wallet.sessionCount)

        // Different squadron with the same proposal index is unaffected by Member 1's pending execution.
        assertNull(pendingStore.findConflicting(otherMultisig, proposalIndex, SignFlowAction.Execute, member2))

        // 2. When Member 1's execution lands on chain, Member 2 MUST NOT see Confirmed attributed to Member 2;
        // Member 1's record is cleared and Member 2 sees AlreadyExecuted from the verified Proposal account.
        chain.status = ProposalStatus.V_executed
        chain.signatureCheckResult = SignatureCheckResult.Landed(
            SignatureStatus(otherMemberSig, 318_000_050L, Commitment.V_finalized, null),
        )
        holder.retry()
        advanceUntilIdle()
        val blocked = assertIs<SignPhase.Blocked>(holder.state.value.phase)
        val unavailable = assertIs<SignBlock.ActionUnavailable>(blocked.block)
        assertEquals(ActionUnavailableReason.AlreadyExecuted, unavailable.reason)
        assertNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.ApproveAndExecute, member1))
        assertEquals(0, wallet.sessionCount)

        // 3. When Member 1's execution expires, Member 1's record is cleared and Member 2 moves straight to Ready.
        chain.status = ProposalStatus.V_approved
        pendingStore.save(
            PendingSubmission(
                multisig = multisig,
                index = proposalIndex,
                action = SignFlowAction.Execute,
                signer = member1,
                signature = otherMemberSig,
                lastValidBlockHeight = 295_000_150L,
                recordedAtMs = nowMs - 1_000L,
            ),
        )
        chain.signatureCheckResult = SignatureCheckResult.Expired(295_000_200L, 295_000_202L)
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        assertNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Execute, member1))
        assertEquals(0, wallet.sessionCount)

        // 4. AND-09 fail-closed check: StaleAsymmetric when readVerifiedProposal mismatches keeps pending record intact.
        val member2Sig = Sig(Base58.encode(ByteArray(64) { (it + 81).toByte() }))
        pendingStore.save(
            PendingSubmission(
                multisig = multisig,
                index = proposalIndex,
                action = SignFlowAction.Execute,
                signer = member2,
                signature = member2Sig,
                lastValidBlockHeight = 295_000_150L,
                recordedAtMs = nowMs - 1_000L,
            ),
        )
        chain.endpointMismatch = true
        chain.signatureCheckResult = SignatureCheckResult.StaleAsymmetric(
            observedStatus = SignatureStatus(
                signature = member2Sig,
                slot = 318_000_020L,
                confirmationStatus = Commitment.V_finalized,
                err = "{\"InstructionError\":[0,{\"Custom\":6001}]}",
            ),
            primaryBlockHeight = 295_000_500L,
            secondaryBlockHeight = 295_000_502L,
        )
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        val mismatchFail = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(holder.state.value.phase).outcome,
        )
        assertTrue(mismatchFail.unsettled)
        assertEquals(PendingSendOutcome.Unknown, mismatchFail.pendingOutcome)
        assertNotNull(pendingStore.load(multisig, proposalIndex, SignFlowAction.Execute, member2))
    }

    @Test
    fun and12And13UnreadableReCheckSignAndSendFallbackAndOtherMemberAttribution() = runTest {
        val nowMs = 1_700_000_010_000L
        val sig1 = Sig(Base58.encode(ByteArray(64) { (it + 91).toByte() }))

        // 1. Unreadable pending Execute by another member (missing lastValidBlockHeight) shows typed
        // SignBlock.PendingSubmissionUnreadable naming member1; FailedOnChain clears it and unlocks Ready.
        val kv = InMemoryLinkStore()
        kv.putString(
            KeyValuePendingSubmissionStore.STORAGE_KEY,
            """[{"multisig":"${multisig.value}","index":"${proposalIndex.value}","action":"Execute","signer":"${member1.value}","signature":"${sig1.value}","recordedAtMs":1700000000000}]""",
        )
        val pendingStore = PendingSubmissionStore.fromKeyValue(kv)
        val chain = MutableChainState(
            status = ProposalStatus.V_approved,
            statusAtMs = nowMs - 60_000L,
            approved = mutableListOf(member1, member2),
            timeLockSec = 0L,
            chainNowMs = nowMs,
        )
        chain.signatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        val (holder, wallet, _) = createHarness(
            chain = chain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = pendingStore,
            nowMs = { nowMs },
        )
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        val blocked = assertIs<SignPhase.Blocked>(holder.state.value.phase)
        val unreadableBlock = assertIs<SignBlock.PendingSubmissionUnreadable>(blocked.block)
        assertEquals(sig1, unreadableBlock.signature)
        assertEquals(member1, unreadableBlock.pendingSigner)
        assertTrue(unreadableBlock.message.contains(SignRules.shortAddress(member1.value)))
        assertEquals(0, wallet.sessionCount)

        // Both endpoints decide FailedOnChain -> clears unreadable entry and moves member2 to Ready.
        chain.signatureCheckResult = SignatureCheckResult.FailedOnChain(
            SignRules.NETWORK_REFUSED_MESSAGE,
            SignatureStatus(sig1, 318_000_040L, Commitment.V_finalized, "\"InstructionError\""),
        )
        holder.retry()
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        assertNull(pendingStore.findConflict(multisig, proposalIndex, SignFlowAction.Execute, member2))
        assertEquals(0, wallet.sessionCount)

        // 2. Post-sign save failure on SignAndSend (verifyWritable passes before wallet opens, save fails
        // after wallet broadcasts): retains in-memory fallback, reports unsettled, blocks second session.
        val postSignFailStore = object : PendingSubmissionStore {
            private val delegate = PendingSubmissionStore.inMemory()
            override fun load(multisig: Address, index: U64, action: SignFlowAction, signer: Address) =
                delegate.load(multisig, index, action, signer)
            override fun loadForProposal(multisig: Address, index: U64, signer: Address) =
                delegate.loadForProposal(multisig, index, signer)
            override fun loadPendingExecutions(multisig: Address, index: U64) =
                delegate.loadPendingExecutions(multisig, index)
            override fun verifyWritable() {}
            override fun reserve(dispatch: WalletDispatch) = delegate.reserve(dispatch)
            override fun isMemoryOnly(submission: PendingSubmission) = delegate.isMemoryOnly(submission)
            override fun save(submission: PendingSubmission) {
                throw PendingSubmissionPersistenceException("disk full after broadcast")
            }
            override fun clear(multisig: Address, index: U64, action: SignFlowAction, signer: Address) =
                delegate.clear(multisig, index, action, signer)
            override fun findConflict(multisig: Address, index: U64, action: SignFlowAction, signer: Address) =
                delegate.findConflict(multisig, index, action, signer)
            override fun retainInMemoryFallback(submission: PendingSubmission) =
                delegate.retainInMemoryFallback(submission)
        }
        val rejectChain = MutableChainState(chainNowMs = nowMs)
        rejectChain.signatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        val (rejectHolder, rejectWallet, _) = createHarness(
            chain = rejectChain,
            capabilities = defaultCaps,
            pendingSubmissionStore = postSignFailStore,
            signRoute = SignRoute.SignAndSend,
            nowMs = { nowMs },
        )
        rejectHolder.reject(multisig, proposalIndex)
        advanceUntilIdle()
        rejectHolder.onHoldProgress(1.0f)
        advanceUntilIdle()
        val postFail = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(rejectHolder.state.value.phase).outcome,
        )
        assertTrue(postFail.unsettled)
        assertEquals(PendingSendOutcome.Unknown, postFail.pendingOutcome)
        assertEquals(member2, postFail.pendingSigner)
        assertFalse(postFail.isOtherMember(member2))
        val sentSig = assertNotNull(postFail.signature)
        assertEquals(1, rejectWallet.sessionCount)

        // Retry reconciles the in-memory fallback without opening a second wallet session.
        rejectHolder.retry()
        advanceUntilIdle()
        val stillUnsettled = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(rejectHolder.state.value.phase).outcome,
        )
        assertEquals(sentSig, stillUnsettled.signature)
        assertEquals(1, rejectWallet.sessionCount)

        // 3. Positive control for AND-13: own pending Execute sets pendingSigner == member2, isOtherMember == false,
        // and keeps normal "Check proposal" wording (no other-member banner).
        val ownStore = PendingSubmissionStore.inMemory()
        ownStore.save(
            PendingSubmission(
                multisig = multisig,
                index = proposalIndex,
                action = SignFlowAction.Execute,
                signer = member2,
                signature = sig1,
                lastValidBlockHeight = 295_000_160L,
                recordedAtMs = nowMs - 1_000L,
            ),
        )
        val ownGate = CompletableDeferred<SignatureCheckResult>()
        val ownChain = MutableChainState(
            status = ProposalStatus.V_approved,
            statusAtMs = nowMs - 60_000L,
            approved = mutableListOf(member1, member2),
            timeLockSec = 0L,
            chainNowMs = nowMs,
        )
        val (ownHolder, _, _) = createHarness(
            chain = ownChain,
            capabilities = signOnlyCaps,
            pendingSubmissionStore = ownStore,
            nowMs = { nowMs },
        )
        ownChain.signatureCheckResult = SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        ownHolder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        val ownUnknown = assertIs<SignResultOutcome.Failed>(
            assertIs<SignPhase.Result>(ownHolder.state.value.phase).outcome,
        )
        assertEquals(member2, ownUnknown.pendingSigner)
        assertFalse(ownUnknown.isOtherMember(member2))
        assertEquals("Check proposal", ownUnknown.headline)
        ownGate.cancel()
    }


    @Test
    fun rapidHoldAlwaysRechecksPermissionsVotesAndEndpoints() = runTest {
        val changes: List<(MutableChainState) -> Unit> = listOf(
            { it.voters = listOf(member1) },
            { it.rejected.add(member2) },
            { it.executors = emptyList() },
            { it.endpointMismatch = true },
        )
        for (change in changes) {
            val chain = MutableChainState()
            val (holder, wallet, _) = createHarness(chain = chain, nowMs = { chain.chainNowMs })
            holder.approve(multisig, proposalIndex)
            advanceUntilIdle()
            assertTrue(holder.state.value.hold.enabled)
            val reads = chain.readCalls
            change(chain)
            // The clock has not advanced. A 20-second cache would release these transactions.
            holder.onHoldProgress(1f)
            advanceUntilIdle()
            assertTrue(chain.readCalls > reads)
            assertIs<SignPhase.Blocked>(holder.state.value.phase)
            assertFalse(holder.state.value.hold.enabled)
            assertEquals(0, wallet.sessionCount)
            assertEquals(0, chain.sendCalls)
        }
    }

    @Test
    fun changedProposalBetweenDetailAndSheetRequiresAnotherReview() = runTest {
        val chain = MutableChainState()
        val seen = chain.snapshot(chain.chainNowMs)
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { chain.chainNowMs })
        chain.approved.clear()
        holder.selectAction(multisig, proposalIndex, SignFlowAction.Approve, seen.proposal, seen)
        advanceUntilIdle()
        val blocked = assertIs<SignPhase.Blocked>(holder.state.value.phase)
        assertEquals("changed", assertIs<SignBlock.VerificationRefused>(blocked.block).code)
        holder.acknowledge(true)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        assertEquals(0, wallet.sessionCount)
        assertEquals(0, chain.sendCalls)
    }

    @Test
    fun slowReturnLosingVotingPermissionDiscardsTheSignature() = runTest {
        val chain = MutableChainState()
        val (holder, wallet, _) = createHarness(
            chain = chain, nowMs = { chain.chainNowMs },
            onSignTransactions = { release ->
                chain.chainNowMs += 45_000
                chain.voters = listOf(member1)
                member2Pair.signTransaction(release.transaction())
            },
        )
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        assertEquals(5_000L.toBigInteger(), holder.state.value.feePreview?.estimatedLamports)
        holder.onHoldProgress(1f)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        assertEquals(1, wallet.sessionCount)
        assertIs<SignPhase.Blocked>(holder.state.value.phase)
        assertFalse(holder.state.value.sessionActive)
        assertEquals(0, chain.sendCalls)
        assertEquals(0, chain.confirmCalls)
    }

    @Test
    fun executionSimulationRunsAgainAtTheEndOfTheHold() = runTest {
        val chain = MutableChainState(
            status = ProposalStatus.V_approved,
            approved = mutableListOf(member1, member2),
            statusAtMs = 1_700_000_000_000L,
            chainNowMs = 1_700_001_000_000L,
            timeLockSec = 60L,
        )
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { chain.chainNowMs })
        holder.execute(multisig, proposalIndex)
        advanceUntilIdle()
        assertTrue(holder.state.value.hold.enabled)
        chain.executeSimulation = chain.executeSimulation.copy(verdict = SimulationCheckVerdict.V_contradicted)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        assertIs<SignBlock.ExecuteCheckFailed>(assertIs<SignPhase.Blocked>(holder.state.value.phase).block)
        assertEquals(0, wallet.sessionCount)
        assertEquals(0, chain.sendCalls)
    }

    private fun TestScope.voteAndReadBack(
        action: SignFlowAction = SignFlowAction.Cancel,
        update: MutableChainState.() -> Unit,
    ): SignResultOutcome.Confirmed {
        val chain = MutableChainState(
            voters = listOf(member1, member2, observer),
            status = if (action == SignFlowAction.Cancel) ProposalStatus.V_approved else ProposalStatus.V_active,
            approved = if (action == SignFlowAction.Cancel) mutableListOf(member1, member2) else mutableListOf(member1),
        )
        chain.onSendSignedTransaction = { chain.update(); null }
        val (holder, wallet, _) = createHarness(chain = chain, nowMs = { chain.chainNowMs })
        holder.selectAction(multisig, proposalIndex, action)
        advanceUntilIdle()
        assertIs<SignPhase.Ready>(holder.state.value.phase)
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        assertEquals(listOf(1), wallet.payloadsPerSession)
        assertEquals(1, chain.sendCalls)
        assertEquals(1, chain.confirmCalls)
        return assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
    }

    @Test fun aBallotIsNotCancellationOrRejectionUntilTheProposalChangesStatus() = runTest {
        val first = voteAndReadBack { cancelled.add(member2) }
        assertEquals("Cancellation vote recorded", first.heading())
        assertEquals(first.heading(), first.resultWord)
        assertTrue(first.detail().contains("1 of 2"))
        assertTrue(first.detail().contains("doesn’t pause execution"))
        val last = voteAndReadBack {
            cancelled.addAll(listOf(member1, member2))
            status = ProposalStatus.V_cancelled
        }
        assertEquals("Proposal cancelled", last.heading())
        assertEquals("Cancelled", last.resultWord)
        val race = voteAndReadBack { cancelled.add(member2); status = ProposalStatus.V_executed }
        assertEquals("Cancellation vote recorded", race.heading())
        assertTrue(race.detail().contains("executed before"))
        val against = voteAndReadBack(SignFlowAction.Reject) { rejected.add(member2) }
        assertEquals("Rejection vote recorded", against.resultWord)
        val stopped = voteAndReadBack(SignFlowAction.Reject) {
            rejected.addAll(listOf(member2, observer))
            status = ProposalStatus.V_rejected
        }
        assertEquals("Rejected", stopped.resultWord)
        assertEquals("Proposal rejected", stopped.heading())
    }

    @Test fun noTerminalClaimOnLagMismatchOrWrongProposalAfterSending() = runTest {
        val failures: List<MutableChainState.() -> Unit> = listOf(
            { snapshotSlot = 318_000_049L },
            { alterView = { view -> view.copy(read = view.read.copy(accounts = view.read.accounts.map {
                if (it.address == view.pdas.proposal) it.copy(slot = 318_000_049L) else it
            })) } },
            { endpointMismatch = true },
            { alterView = { it.copy(index = U64("9")) } },
            { alterView = { it.copy(multisig = observer) } },
            { alterView = { it.copy(vaultIndex = 1L) } },
            { alterView = { it.copy(pdas = it.pdas.copy(proposal = observer)) } },
            { alterView = { it.copy(read = it.read.copy(endpoints = it.read.endpoints.reversed())) } },
            { alterView = { it.copy(read = it.read.copy(accounts = it.read.accounts.dropLast(1))) } },
        )
        failures.forEach { fail ->
            val result = voteAndReadBack {
                status = ProposalStatus.V_cancelled
                cancelled.addAll(listOf(member1, member2))
                fail()
            }
            assertNull(result.proposalAfter)
            assertEquals("Cancellation vote recorded", result.resultWord)
            assertEquals(result.resultWord, result.heading())
            assertTrue(result.detail().contains("unavailable"))
        }
    }

    @Test fun recoveryCannotReportCancellationFromAnOlderReadOrAnotherTarget() = runTest {
        val sig = Sig(Base58.encode(ByteArray(64) { 91 }))
        for (case in listOf("older", "elsewhere", "current")) {
            val pending = PendingSubmissionStore.inMemory()
            val chain = MutableChainState(
                status = ProposalStatus.V_cancelled,
                cancelled = mutableListOf(member1, member2),
                signatureCheckResult = SignatureCheckResult.Landed(
                    SignatureStatus(sig, 318_000_088L, Commitment.V_confirmed, null),
                ),
            )
            if (case == "older") chain.snapshotSlot = 318_000_087L
            if (case == "elsewhere") chain.alterView = { it.copy(multisig = observer) }
            val (holder, wallet, _) = createHarness(chain, pendingSubmissionStore = pending, nowMs = { chain.chainNowMs })
            pending.save(PendingSubmission(multisig, proposalIndex, SignFlowAction.Cancel, member2, sig,
                295_000_150L, chain.chainNowMs - 1_000L))
            holder.cancel(multisig, proposalIndex)
            advanceUntilIdle()
            val result = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
            assertEquals(if (case == "current") "Cancelled" else "Cancellation vote recorded", result.resultWord)
            assertEquals(0, wallet.sessionCount)
            assertEquals(0, chain.sendCalls)
        }
    }

    @Test fun anotherSubmissionAppearingAtHoldReportsTheOriginalAction() = runTest {
        val pending = PendingSubmissionStore.inMemory()
        val chain = MutableChainState()
        val (holder, wallet, _) = createHarness(chain, pendingSubmissionStore = pending, nowMs = { chain.chainNowMs })
        holder.approve(multisig, proposalIndex)
        advanceUntilIdle()
        val sig = Sig(Base58.encode(ByteArray(64) { 92 }))
        chain.status = ProposalStatus.V_executed
        chain.signatureCheckResult = SignatureCheckResult.Landed(SignatureStatus(sig, 318_000_088L, Commitment.V_finalized, null))
        pending.save(PendingSubmission(multisig, proposalIndex, SignFlowAction.ApproveAndExecute, member2, sig,
            295_000_150L, chain.chainNowMs - 1_000L))
        holder.onHoldProgress(1f)
        advanceUntilIdle()
        val result = assertIs<SignResultOutcome.Confirmed>(assertIs<SignPhase.Result>(holder.state.value.phase).outcome)
        assertEquals(SignFlowAction.ApproveAndExecute, result.action)
        assertEquals("Execution confirmed", result.heading())
        assertEquals(0, holder.state.value.walletSessionsCompleted)
        assertEquals(0, wallet.sessionCount)
        assertEquals(0, chain.sendCalls)
    }

    @Test fun delayedWalletDiscardedAfterAccountSquadronVaultOrCancellationChange() = runTest {
        for (case in listOf("account", "squadron", "vault", "cancelled", "roster", "clock")) {
            val chain = MutableChainState(
                status = ProposalStatus.V_approved, approved = mutableListOf(member1, member2),
                chainNowMs = 1_700_000_061_000L, timeLockSec = 60L,
            )
            val store = connectedStore()
            var selected = multisig
            val (holder, wallet, _) = createHarness(
                chain, nowMs = { chain.chainNowMs }, store = store,
                scopeStillValid = { selected == multisig },
                onSignTransactions = { release ->
                    val signed = member2Pair.signTransaction(release.transaction())
                    chain.chainNowMs += 12_000L
                    when (case) {
                        "account" -> store.save(requireNotNull(store.load()).copy(account = WalletTestData.keyPair(404).account("Replacement")))
                        "squadron" -> selected = observer
                        "vault" -> chain.alterView = { it.copy(vaultIndex = 1L) }
                        "cancelled" -> chain.status = ProposalStatus.V_cancelled
                        "roster" -> chain.roster = listOf(member1, member2, observer)
                        "clock" -> chain.timeLockSec = 600L
                    }
                    signed
                },
            )
            holder.execute(multisig, proposalIndex)
            advanceUntilIdle()
            holder.onHoldProgress(1f)
            advanceUntilIdle()
            assertEquals(1, wallet.sessionCount, case)
            assertEquals(0, chain.sendCalls, case)
            assertEquals(0, chain.confirmCalls, case)
            assertFalse(holder.state.value.sessionActive, case)
            assertFalse(holder.state.value.hold.enabled, case)
        }
    }

    private fun hexToBytes(hex: String): ByteArray {
        val out = ByteArrayOutputStream(hex.length / 2)
        var i = 0
        while (i < hex.length) {
            out.write(hex.substring(i, i + 2).toInt(16))
            i += 2
        }
        return out.toByteArray()
    }
}
