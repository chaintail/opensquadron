package com.opensquadron.app.feature.sign

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.live.VerifiedChainReader
import com.opensquadron.app.data.live.VerifiedConfigTransactionDecoder
import java.math.BigInteger
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.abs
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.JupiterRequests
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.extra.ConfigContext
import opensquadron.chaincore.decode.extra.SpendingLimitBaseline
import opensquadron.chaincore.decode.extra.createExtraDecoderRegistry
import opensquadron.chaincore.decode.extra.decodeConfigTransaction
import opensquadron.chaincore.decode.percolator.registerPercolator
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.LookupTable
import opensquadron.chaincore.model.Member
import opensquadron.chaincore.model.MemberKind
import opensquadron.chaincore.model.OuterPrelude
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.model.Settlement
import opensquadron.chaincore.model.SettlementFailed
import opensquadron.chaincore.model.SettlementFilled
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.SettlementRefundPending
import opensquadron.chaincore.model.SettlementRefunded
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.SimulationCheck
import opensquadron.chaincore.model.SimulationCheckScope
import opensquadron.chaincore.model.SimulationCheckVerdict
import opensquadron.chaincore.model.SimulationResult
import opensquadron.chaincore.model.SpendingLimitView
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.model.SquadronSnapshotVaultsItem
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.model.VerifiedRead
import opensquadron.chaincore.rpc.AgreedHeightsDecision
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.BlockhashExpiryDecision
import opensquadron.chaincore.rpc.EndpointHeightReading
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.rpc.MAX_SLOT_GAP
import opensquadron.chaincore.rpc.NON_ATOMIC_SLOT_JITTER
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.rpc.RpcProtocolException
import opensquadron.chaincore.rpc.RpcResponseException
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.RpcTransportException
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.ApprovalExecutionBuilder
import opensquadron.chaincore.tx.create.ConfigExecuteBuilder
import opensquadron.chaincore.tx.execute.ExecuteBuilder
import opensquadron.chaincore.tx.vote.VoteBuilder
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction
import opensquadron.chaincore.tx.wire.UnsignedTransaction

/** Result of reading and decoding one proposal from two independent RPC endpoints. */
sealed interface SignReadResult {
    data class Success(val snapshot: VerifiedProposalSnapshot) : SignReadResult
    data class EndpointMismatch(val endpoints: List<String>, val read: VerifiedRead? = null) : SignReadResult
    data class NotFound(val resource: String) : SignReadResult
    data class Failure(val code: String, val message: String) : SignReadResult
}

/** Result of building (and, for execute, simulating) a transaction locally on the device. */
sealed interface BuildTransactionResult {
    data class Prepared(val preparedTx: PreparedTx, val executeCheck: SimulationCheck? = null) : BuildTransactionResult
    data class ExecuteSimulationFailed(val check: SimulationCheck) : BuildTransactionResult
    data class TimeLocked(val releaseAtChainMs: Long) : BuildTransactionResult
    data class EndpointMismatch(val endpoints: List<String>, val read: VerifiedRead? = null) : BuildTransactionResult
    data object PreludeRequiresSeparateExecute : BuildTransactionResult
    data class Failure(val message: String) : BuildTransactionResult
}

/** Result of broadcasting a locally verified signed transaction through the device's RPC. */
sealed interface SendResult {
    data class Sent(val signature: Sig) : SendResult
    data class Failure(val message: String) : SendResult
}

/**
 * Point-in-time status of a signed transaction decided strictly from both independent RPC endpoints.
 *
 * - [Landed]: both endpoints confirm or finalize the signature at the same slot with no error.
 * - [FailedOnChain]: both endpoints confirm or finalize the signature at the same slot with an error.
 * - [Expired]: neither endpoint has a status for the signature and both report plausible,
 *   agreeing block heights past `lastValidBlockHeight` (re-checked after reading block height).
 * - [StaleAsymmetric]: one endpoint returns a finalized historical status while the other returns
 *   null (archive vs pruned RPC history), AND both endpoints report plausible, agreeing block
 *   heights past `lastValidBlockHeight` so the signature can never land in the future; callers
 *   reconcile against a two-endpoint verified proposal read before clearing pending state.
 * - [Unknown]: anything else (still confirming, seen on one endpoint only before expiry,
 *   endpoints disagree, implausible block height, or either endpoint failed). Never unlocks a
 *   second wallet session.
 */
sealed interface SignatureCheckResult {
    data class Landed(val status: SignatureStatus) : SignatureCheckResult
    data class FailedOnChain(val message: String, val status: SignatureStatus) : SignatureCheckResult
    data class Expired(val primaryBlockHeight: Long, val secondaryBlockHeight: Long) : SignatureCheckResult
    data class StaleAsymmetric(
        val observedStatus: SignatureStatus,
        val primaryBlockHeight: Long,
        val secondaryBlockHeight: Long,
    ) : SignatureCheckResult
    data class Unknown(val reason: String) : SignatureCheckResult
}

/** Result of waiting for a sent transaction signature to be decided across both RPC endpoints. */
sealed interface ConfirmResult {
    data class Confirmed(val status: SignatureStatus) : ConfirmResult
    data class Failed(val message: String, val status: SignatureStatus? = null) : ConfirmResult
    data class Expired(val primaryBlockHeight: Long, val secondaryBlockHeight: Long) : ConfirmResult
    data class Unknown(val message: String) : ConfirmResult
    data object TimedOut : ConfirmResult
}

/** Verified Solana Clock sysvar read under the two-endpoint Clock rule. */
sealed interface ClockReadResult {
    data class Success(
        val slot: Long,
        val epoch: Long,
        val unixTimestampSec: Long,
        val endpoints: List<String>,
    ) : ClockReadResult

    data class Mismatch(val endpoints: List<String>) : ClockReadResult
    data class Failure(val message: String) : ClockReadResult
}

/** Reads the Solana Clock sysvar from two independent RPC endpoints. */
interface ChainClockReader {
    suspend fun readVerifiedClock(minContextSlot: Long? = null): ClockReadResult
}

/** Optional permissionless outer prelude required before a venue's vault execute. */
fun interface PreludeProvider {
    suspend fun buildOuterPrelude(snapshot: VerifiedProposalSnapshot): OuterPrelude?

    companion object {
        val None: PreludeProvider = PreludeProvider { null }
    }
}

/** Signing-path chain boundary: verified reads, local tx building, execute simulation and confirmation. */
interface SignChainGateway {
    suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult
    suspend fun prepareTransaction(
        action: SignFlowAction,
        snapshot: VerifiedProposalSnapshot,
        member: Address,
    ): BuildTransactionResult

    suspend fun sendSignedTransaction(signedTransaction: ByteArray): SendResult =
        SendResult.Failure("Signed transaction submission is not enabled for this gateway.")

    /** Point-in-time check of [signature] against [lastValidBlockHeight] across both endpoints. */
    suspend fun checkSignatureStatus(signature: Sig, lastValidBlockHeight: Long): SignatureCheckResult {
        return when (val result = confirmSignature(signature, lastValidBlockHeight)) {
            is ConfirmResult.Confirmed -> SignatureCheckResult.Landed(result.status)
            is ConfirmResult.Failed -> {
                val status = result.status
                if (status != null && status.err != null) {
                    SignatureCheckResult.FailedOnChain(result.message, status)
                } else {
                    SignatureCheckResult.Unknown(result.message)
                }
            }
            is ConfirmResult.Expired -> SignatureCheckResult.Expired(
                result.primaryBlockHeight,
                result.secondaryBlockHeight,
            )
            is ConfirmResult.Unknown -> SignatureCheckResult.Unknown(result.message)
            ConfirmResult.TimedOut -> SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        }
    }

    /**
     * Point-in-time check of [signature] across both independent RPC endpoints without any
     * `lastValidBlockHeight` expiry decision. Used to re-check an unreadable or incomplete stored
     * pending record that lacks a trustworthy `lastValidBlockHeight`: decides only [SignatureCheckResult.Landed]
     * or [SignatureCheckResult.FailedOnChain] when both endpoints agree at the same slot, never
     * [SignatureCheckResult.Expired] or [SignatureCheckResult.StaleAsymmetric].
     */
    suspend fun checkSignatureStatusWithoutExpiry(signature: Sig): SignatureCheckResult {
        return when (val checked = checkSignatureStatus(signature, Long.MAX_VALUE)) {
            is SignatureCheckResult.Landed -> checked
            is SignatureCheckResult.FailedOnChain -> checked
            is SignatureCheckResult.Expired,
            is SignatureCheckResult.StaleAsymmetric,
            is SignatureCheckResult.Unknown -> SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        }
    }

    suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult
}

/** Pre-execute verified snapshot of a keeper-settled position account. */
data class SettlementBaseline(
    val slot: Long,
    val position: Address,
    val existed: Boolean,
    val owner: Address?,
    val sizeUsdRaw: BigInteger,
    val updatedAtSec: BigInteger?,
)

/** Tracks post-execute settlement for keeper-settled venues (such as Jupiter Perps). */
interface SettlementTracker {
    suspend fun captureBaseline(snapshot: VerifiedProposalSnapshot): SettlementBaseline? = null

    suspend fun checkSettlement(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
        nowMs: Long,
    ): Settlement

    companion object {
        val None: SettlementTracker = object : SettlementTracker {
            override suspend fun checkSettlement(
                snapshot: VerifiedProposalSnapshot,
                executeSignature: Sig,
                executeSlot: Long,
                baseline: SettlementBaseline?,
                nowMs: Long,
            ): Settlement = SettlementFailed(code = "SETTLEMENT_UNAVAILABLE", retryable = false)
        }
    }
}

/**
 * Applies the Clock rule of `packages/solana/src/clock.ts`:
 * reads the 40-byte Clock sysvar from both independent endpoints, checks owner == Sysvar program,
 * checks slot gap <= 150 and timestamp gap <= 150s, and returns the earlier timestamp so a
 * time-lock decision never unlocks early.
 */
class TwoEndpointChainClockReader(
    private val primaryRpc: SolanaRpc,
    private val secondaryRpc: SolanaRpc,
    private val commitment: String = "confirmed",
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : ChainClockReader {

    override suspend fun readVerifiedClock(minContextSlot: Long?): ClockReadResult = runInterruptible(ioDispatcher) {
        val endpoints = listOf(primaryRpc.endpoint, secondaryRpc.endpoint)
        try {
            val firstRaw = primaryRpc.getAccount(CLOCK_SYSVAR, commitment, minContextSlot)
            val secondRaw = secondaryRpc.getAccount(CLOCK_SYSVAR, commitment, minContextSlot)
            val first = firstRaw?.let(::parseClock)
            val second = secondRaw?.let(::parseClock)
            if (first == null || second == null) {
                return@runInterruptible ClockReadResult.Mismatch(endpoints)
            }
            if (abs(first.slot - second.slot) > MAX_SLOT_GAP) {
                return@runInterruptible ClockReadResult.Mismatch(endpoints)
            }
            if (abs(first.unixTimestampSec - second.unixTimestampSec) > MAX_CLOCK_SECONDS_GAP) {
                return@runInterruptible ClockReadResult.Mismatch(endpoints)
            }
            val earlier = when {
                first.unixTimestampSec != second.unixTimestampSec ->
                    if (first.unixTimestampSec < second.unixTimestampSec) first else second
                first.slot <= second.slot -> first
                else -> second
            }
            ClockReadResult.Success(
                slot = earlier.slot,
                epoch = earlier.epoch,
                unixTimestampSec = earlier.unixTimestampSec,
                endpoints = endpoints,
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            ClockReadResult.Failure(error.message ?: error.javaClass.simpleName)
        }
    }

    private data class ParsedClock(val slot: Long, val epoch: Long, val unixTimestampSec: Long)

    private fun parseClock(raw: JsonObject): ParsedClock? {
        val info = try {
            ContractJson.decode<AccountInfo>("AccountInfo", raw.toString())
        } catch (_: Exception) {
            return null
        }
        if (info.address.value != CLOCK_SYSVAR || info.owner.value != SYSVAR_OWNER || info.executable) {
            return null
        }
        val data = SignCrypto.decodeCanonicalBase64(info.dataB64) ?: return null
        if (data.size != 40) return null
        val buf = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN)
        val slot = buf.getLong(0)
        val epoch = buf.getLong(16)
        val unixTimestamp = buf.getLong(32)
        if (slot < 0L || epoch < 0L || unixTimestamp < 0L) return null
        return ParsedClock(slot, epoch, unixTimestamp)
    }

    companion object {
        const val CLOCK_SYSVAR: String = "SysvarC1ock11111111111111111111111111111111"
        const val SYSVAR_OWNER: String = "Sysvar1111111111111111111111111111111111111"
        const val MAX_SLOT_GAP: Long = 150L
        const val MAX_CLOCK_SECONDS_GAP: Long = 150L
    }
}

/**
 * Live Android signing-path chain gateway built on [VerifiedChainReader] and `chaincore`:
 *
 * - Reads Multisig, Proposal, VaultTransaction/ConfigTransaction, lookup tables and token metadata
 *   from two independent RPC endpoints through [VerifiedChainReader] and [SolanaRpc.readVerified].
 * - Verifies raw transaction account SHA-256 hashes match the [VerifiedChainReader] receipt.
 * - Reads the Clock sysvar from both endpoints under the Clock rule.
 * - Builds approve, reject, cancel v2, vault execute v0, config execute and time-lock-0
 *   approve-and-execute transactions natively on device via `chaincore` builders.
 * - Simulates real execute transactions on the device's RPC as a mandatory non-acknowledgeable gate
 *   and sizes compute unit limits from simulation + 20% headroom with heap frame for vault executes.
 */
class LiveSignChainGateway(
    primaryRpcEndpoint: String,
    verificationRpcEndpoint: String,
    private val rpcTransport: RpcTransport = HttpRpcTransport(),
    private val commitment: String = "confirmed",
    decoderRegistry: DecoderRegistry = defaultSigningDecoderRegistry(),
    private val preludeProvider: PreludeProvider = PreludeProvider.None,
    clockReader: ChainClockReader? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val nowMsProvider: () -> Long = System::currentTimeMillis,
    private val confirmPollIntervalMs: Long = 500L,
    private val confirmTimeoutMs: Long = 90_000L,
) : SignChainGateway {

    private val previousHeightsBySignature = ConcurrentHashMap<Sig, MutableMap<String, EndpointHeightReading>>()
    private val blockhashRequestIds = AtomicLong(0L)

    private val verifiedRpc = SolanaRpc(
        endpoint = primaryRpcEndpoint,
        verificationEndpoint = verificationRpcEndpoint,
        transport = rpcTransport,
        defaultCommitment = commitment,
    )
    private val primaryRpc = SolanaRpc(
        endpoint = primaryRpcEndpoint,
        transport = rpcTransport,
        defaultCommitment = commitment,
    )
    private val secondaryRpc = SolanaRpc(
        endpoint = verificationRpcEndpoint,
        transport = rpcTransport,
        defaultCommitment = commitment,
    )
    private val primaryUri = URI(primaryRpcEndpoint)
    private val secondaryUri = URI(verificationRpcEndpoint)
    private val clock: ChainClockReader = clockReader
        ?: TwoEndpointChainClockReader(primaryRpc, secondaryRpc, commitment, ioDispatcher)

    private val verifiedConfigDecoder = VerifiedConfigTransactionDecoder { tx, multisig, spendingLimits, baseline, assets ->
        val snapshot = snapshotFromMultisig(multisig, Address(tx.multisig), spendingLimits)
        val txAddress = Address(SquadsPda.transaction(tx.multisig, tx.index).pubkey)
        decodeConfigTransaction(
            accountAddress = txAddress,
            account = tx,
            snapshot = snapshot,
            context = ConfigContext(assets = assets, spendingLimitBaseline = baseline),
        ).toDecodeResult()
    }

    private val verifiedReader = VerifiedChainReader(
        rpc = verifiedRpc,
        commitment = commitment,
        decoderRegistry = decoderRegistry,
        verifiedConfigDecoder = verifiedConfigDecoder,
    )

    override suspend fun readVerifiedProposal(multisig: Address, index: U64): SignReadResult {
        val loaded = runInterruptible(ioDispatcher) {
            verifiedReader.loadProposal(multisig, index)
        }
        val proposalView = when (loaded) {
            is RepositoryResult.Success -> loaded.value
            is RepositoryResult.EndpointMismatch ->
                return SignReadResult.EndpointMismatch(loaded.read.endpoints, loaded.read)
            is RepositoryResult.NotFound -> return SignReadResult.NotFound(loaded.resource)
            is RepositoryResult.Unavailable ->
                return SignReadResult.Failure("UNAVAILABLE", "${loaded.resource} is unavailable.")
            is RepositoryResult.Failure -> return SignReadResult.Failure(loaded.code, loaded.message)
        }

        if (!proposalView.read.match || proposalView.read.endpoints.size != 2 ||
            proposalView.read.endpoints[0] == proposalView.read.endpoints[1]
        ) {
            return SignReadResult.EndpointMismatch(proposalView.read.endpoints, proposalView.read)
        }

        val receiptByAddress = proposalView.read.accounts.associateBy { it.address.value }
        val minSlot = proposalView.read.accounts.minOfOrNull { it.slot } ?: 0L
        val maxSlot = proposalView.read.accounts.maxOfOrNull { it.slot } ?: 0L

        // Read raw verified Multisig and Transaction accounts and bind their SHA-256 hashes to the
        // VerifiedChainReader receipt so execute building and intent hashing use identical bytes.
        val rawPair = readVerifiedAccounts(
            addresses = listOf(multisig.value, proposalView.pdas.transaction.value),
            minContextSlot = minSlot,
            expectedEndpoints = proposalView.read.endpoints,
        )
        val rawResult = when (rawPair) {
            is VerifiedBatchOutcome.Success -> rawPair.result
            is VerifiedBatchOutcome.Mismatch ->
                return SignReadResult.EndpointMismatch(rawPair.endpoints, rawPair.read)
            is VerifiedBatchOutcome.Failure ->
                return SignReadResult.Failure(rawPair.code, rawPair.message)
        }

        val multisigInfo = rawResult.accounts[0]
            ?: return SignReadResult.NotFound("squadron")
        val txInfo = rawResult.accounts[1]
            ?: return SignReadResult.NotFound("proposal")

        val txBytes = SignCrypto.decodeCanonicalBase64(txInfo.dataB64)
            ?: return SignReadResult.Failure("RPC_PROTOCOL", "Noncanonical transaction account base64.")
        val multisigBytes = SignCrypto.decodeCanonicalBase64(multisigInfo.dataB64)
            ?: return SignReadResult.Failure("RPC_PROTOCOL", "Noncanonical multisig account base64.")

        val expectedTxHash = receiptByAddress[proposalView.pdas.transaction.value]?.dataHash
        if (expectedTxHash == null || SignCrypto.sha256Hex(txBytes) != expectedTxHash) {
            return SignReadResult.EndpointMismatch(proposalView.read.endpoints, proposalView.read)
        }

        val multisigAccount = try {
            SquadsAccounts.decode(multisigInfo.owner.value, multisigBytes, "Multisig") as MultisigAccount
        } catch (error: Exception) {
            return SignReadResult.Failure("DECODE_ERROR", error.message ?: "Could not decode multisig.")
        }

        val storedTx = try {
            SquadsAccounts.decode(txInfo.owner.value, txBytes)
        } catch (error: Exception) {
            return SignReadResult.Failure("DECODE_ERROR", error.message ?: "Could not decode transaction.")
        }

        val extracted = try {
            SignCrypto.extractCanonicalPayload(txBytes)
        } catch (error: Exception) {
            return SignReadResult.Failure("DECODE_ERROR", error.message ?: "Could not extract canonical payload.")
        }

        val lookupTables = when (storedTx) {
            is VaultTransactionAccount -> {
                val keys = storedTx.message.addressTableLookups.map { it.accountKey }.distinct()
                if (keys.isEmpty()) {
                    emptyList()
                } else {
                    when (val tablesOutcome = loadVerifiedLookupTables(keys, minSlot, proposalView.read.endpoints)) {
                        is LookupTablesOutcome.Success -> tablesOutcome.tables
                        is LookupTablesOutcome.Mismatch ->
                            return SignReadResult.EndpointMismatch(tablesOutcome.endpoints, tablesOutcome.read)
                        is LookupTablesOutcome.Failure ->
                            return SignReadResult.Failure(tablesOutcome.code, tablesOutcome.message)
                    }
                }
            }
            else -> emptyList()
        }

        val configActions = if (storedTx is ConfigTransactionAccount) storedTx.actions else emptyList()

        val clockResult = clock.readVerifiedClock(minContextSlot = minSlot)
        val verifiedClock = when (clockResult) {
            is ClockReadResult.Success -> {
                if (clockResult.endpoints != proposalView.read.endpoints) {
                    return SignReadResult.EndpointMismatch(proposalView.read.endpoints, proposalView.read)
                }
                clockResult
            }
            is ClockReadResult.Mismatch ->
                return SignReadResult.EndpointMismatch(clockResult.endpoints, null)
            is ClockReadResult.Failure ->
                return SignReadResult.Failure("CLOCK_ERROR", clockResult.message)
        }

        val voters = multisigAccount.members
            .filter { (it.permissions.mask and 2) != 0 }
            .map { Address(it.key) }
        val executors = multisigAccount.members
            .filter { (it.permissions.mask and 4) != 0 }
            .map { Address(it.key) }

        val snapshot = VerifiedProposalSnapshot(
            proposal = proposalView,
            voters = voters,
            executors = executors,
            timeLockSec = multisigAccount.timeLock,
            slot = maxOf(maxSlot, multisigInfo.slot, txInfo.slot),
            payload = extracted.payload,
            transactionAccountBytes = txBytes,
            lookupTables = lookupTables,
            configActions = configActions,
            chainNowMs = verifiedClock.unixTimestampSec * 1000L,
            readAtLocalMs = nowMsProvider(),
        )
        return SignReadResult.Success(snapshot)
    }

    override suspend fun prepareTransaction(
        action: SignFlowAction,
        snapshot: VerifiedProposalSnapshot,
        member: Address,
    ): BuildTransactionResult {
        val view = snapshot.proposal
        if (!view.read.match) {
            return BuildTransactionResult.EndpointMismatch(view.read.endpoints, view.read)
        }

        if (action == SignFlowAction.Execute && view.status == ProposalStatus.V_approved && snapshot.timeLockSec > 0L) {
            val releaseAtChainMs = view.statusAt + snapshot.timeLockSec * 1000L
            if (snapshot.chainTimeAt(nowMsProvider()) < releaseAtChainMs) {
                return BuildTransactionResult.TimeLocked(releaseAtChainMs)
            }
        }

        val block = try {
            runInterruptible(ioDispatcher) { fetchBlockhash() }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return BuildTransactionResult.Failure(error.message ?: "Could not fetch recent blockhash.")
        }

        return when (action) {
            SignFlowAction.Approve, SignFlowAction.Reject, SignFlowAction.Cancel -> {
                buildVotePreparedTx(action, snapshot, member, block)
            }
            SignFlowAction.Execute -> {
                buildExecutePreparedTx(snapshot, member, block)
            }
            SignFlowAction.ApproveAndExecute -> {
                buildApproveAndExecutePreparedTx(snapshot, member, block)
            }
        }
    }

    override suspend fun sendSignedTransaction(signedTransaction: ByteArray): SendResult =
        runInterruptible(ioDispatcher) {
            try {
                val txB64 = Base64.getEncoder().encodeToString(signedTransaction)
                val sig = verifiedRpc.sendTransaction(txB64, commitment = commitment)
                SendResult.Sent(Sig(sig))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                SendResult.Failure(error.message ?: "Could not submit signed transaction.")
            }
        }

    override suspend fun checkSignatureStatus(
        signature: Sig,
        lastValidBlockHeight: Long,
    ): SignatureCheckResult = runInterruptible(ioDispatcher) {
        try {
            val (first, second) = fetchBothSignatureStatuses(signature)
            when (val initial = evaluateBothStatuses(signature, first, second)) {
                is StatusPairEvaluation.Decided -> {
                    previousHeightsBySignature.remove(signature)
                    return@runInterruptible initial.result
                }
                StatusPairEvaluation.Undecided -> {
                    return@runInterruptible SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
                }
                StatusPairEvaluation.BothMissing, is StatusPairEvaluation.SingleFinalized -> {
                    val previous = previousHeightsFor(signature)
                    val expiry = synchronized(previous) {
                        verifiedRpc.checkBlockhashExpiry(
                            lastValidBlockHeight = lastValidBlockHeight,
                            commitment = commitment,
                            previous = previous,
                        )
                    }
                    if (expiry !is BlockhashExpiryDecision.Expired) {
                        return@runInterruptible SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
                    }
                    // Re-read signature status on both independent endpoints after verifying block height
                    // past expiry so a transaction that landed right before lastValidBlockHeight is never
                    // marked expired or prematurely treated as asymmetrically pruned.
                    val (recheckFirst, recheckSecond) = fetchBothSignatureStatuses(signature)
                    when (val rechecked = evaluateBothStatuses(signature, recheckFirst, recheckSecond)) {
                        is StatusPairEvaluation.Decided -> {
                            previousHeightsBySignature.remove(signature)
                            rechecked.result
                        }
                        StatusPairEvaluation.BothMissing -> {
                            previousHeightsBySignature.remove(signature)
                            SignatureCheckResult.Expired(expiry.heights.first, expiry.heights.second)
                        }
                        is StatusPairEvaluation.SingleFinalized -> {
                            previousHeightsBySignature.remove(signature)
                            SignatureCheckResult.StaleAsymmetric(
                                observedStatus = rechecked.status,
                                primaryBlockHeight = expiry.heights.first,
                                secondaryBlockHeight = expiry.heights.second,
                            )
                        }
                        StatusPairEvaluation.Undecided -> {
                            SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
                        }
                    }
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
        }
    }

    override suspend fun checkSignatureStatusWithoutExpiry(signature: Sig): SignatureCheckResult =
        runInterruptible(ioDispatcher) {
            try {
                val (first, second) = fetchBothSignatureStatuses(signature)
                when (val evaluated = evaluateBothStatuses(signature, first, second)) {
                    is StatusPairEvaluation.Decided -> evaluated.result
                    StatusPairEvaluation.BothMissing,
                    is StatusPairEvaluation.SingleFinalized,
                    StatusPairEvaluation.Undecided ->
                        SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                SignatureCheckResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
            }
        }

    override suspend fun confirmSignature(signature: Sig, lastValidBlockHeight: Long): ConfirmResult {
        val deadlineMs = nowMsProvider() + confirmTimeoutMs
        while (true) {
            when (val checked = checkSignatureStatus(signature, lastValidBlockHeight)) {
                is SignatureCheckResult.Landed -> return ConfirmResult.Confirmed(checked.status)
                is SignatureCheckResult.FailedOnChain -> return ConfirmResult.Failed(checked.message, checked.status)
                is SignatureCheckResult.Expired -> return ConfirmResult.Expired(
                    checked.primaryBlockHeight,
                    checked.secondaryBlockHeight,
                )
                is SignatureCheckResult.StaleAsymmetric ->
                    return ConfirmResult.Unknown(SignRules.TRANSACTION_UNKNOWN_MESSAGE)
                is SignatureCheckResult.Unknown -> {
                    if (nowMsProvider() >= deadlineMs) {
                        return ConfirmResult.TimedOut
                    }
                    delay(confirmPollIntervalMs)
                }
            }
        }
    }

    private fun buildVotePreparedTx(
        action: SignFlowAction,
        snapshot: VerifiedProposalSnapshot,
        member: Address,
        block: RecentBlockhash,
    ): BuildTransactionResult {
        val view = snapshot.proposal
        val (voteWord, ixName) = when (action) {
            SignFlowAction.Approve -> "approve" to "proposal_approve"
            SignFlowAction.Reject -> "reject" to "proposal_reject"
            SignFlowAction.Cancel -> "cancel" to "proposal_cancel_v2"
            else -> return BuildTransactionResult.Failure("Unexpected vote action $action")
        }
        val unsigned = try {
            VoteBuilder.transaction(
                multisig = view.multisig.value,
                index = view.index.value,
                member = member.value,
                vote = voteWord,
                blockhash = block.blockhash,
                computeUnits = VOTE_COMPUTE_FLOOR,
            )
        } catch (error: Exception) {
            return BuildTransactionResult.Failure(error.message ?: "Could not build vote transaction.")
        }
        val prepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(unsigned.wire),
            purpose = PreparedTxPurpose.V_proposal_vote,
            multisig = view.multisig,
            transactionIndex = view.index,
            feePayer = member,
            requiredSigners = unsigned.requiredSigners.map(::Address),
            squadsInstructions = listOf(ixName),
            preludePrograms = emptyList(),
            computeUnitLimit = VOTE_COMPUTE_FLOOR.toLong(),
            heapBytes = null,
            lastValidBlockHeight = block.lastValidBlockHeight,
        )
        return BuildTransactionResult.Prepared(prepared)
    }

    private suspend fun buildExecutePreparedTx(
        snapshot: VerifiedProposalSnapshot,
        member: Address,
        block: RecentBlockhash,
    ): BuildTransactionResult {
        val view = snapshot.proposal
        return when (view.kind) {
            ProposalViewKind.V_vault -> {
                val prelude = try {
                    preludeProvider.buildOuterPrelude(snapshot)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    return BuildTransactionResult.Failure(error.message ?: "Could not build venue prelude.")
                }

                val preludeInstructions = try {
                    validateAndConvertPrelude(prelude, member)
                } catch (error: Exception) {
                    return BuildTransactionResult.Failure(error.message ?: "Invalid venue prelude.")
                }

                val allTables = if (prelude != null && prelude.lookupTables.isNotEmpty()) {
                    val extraKeys = prelude.lookupTables.map { it.value }
                        .filter { key -> snapshot.lookupTables.none { it.key == key } }
                        .distinct()
                    if (extraKeys.isEmpty()) {
                        snapshot.lookupTables
                    } else {
                        when (val extra = loadVerifiedLookupTables(extraKeys, snapshot.slot, view.read.endpoints)) {
                            is LookupTablesOutcome.Success -> snapshot.lookupTables + extra.tables
                            is LookupTablesOutcome.Mismatch ->
                                return BuildTransactionResult.EndpointMismatch(extra.endpoints, extra.read)
                            is LookupTablesOutcome.Failure ->
                                return BuildTransactionResult.Failure(extra.message)
                        }
                    }
                } else {
                    snapshot.lookupTables
                }

                val heapBytes = (prelude?.heapBytes ?: DEFAULT_EXECUTE_HEAP_BYTES.toLong()).toInt()
                val minUnits = maxOf(EXECUTE_COMPUTE_FLOOR, prelude?.computeUnitLimit?.toInt() ?: 0)
                val preludePrograms = preludeInstructions.map { Address(it.programId) }.distinct()

                fun buildTx(units: Int): UnsignedTransaction = ExecuteBuilder.transaction(
                    multisig = view.multisig.value,
                    index = view.index.value,
                    member = member.value,
                    blockhash = block.blockhash,
                    vaultTransactionData = snapshot.transactionAccountBytes,
                    lookupTables = allTables,
                    computeUnits = units,
                    heapBytes = heapBytes,
                    prelude = preludeInstructions,
                )

                simulateAndSizeExecute(
                    purpose = PreparedTxPurpose.V_proposal_execute,
                    snapshot = snapshot,
                    member = member,
                    block = block,
                    squadsInstructions = listOf("vault_transaction_execute"),
                    preludePrograms = preludePrograms,
                    heapBytes = heapBytes,
                    minUnits = minUnits,
                    buildTx = ::buildTx,
                )
            }

            ProposalViewKind.V_config -> {
                val remaining = spendingLimitAccounts(view.multisig.value, snapshot.configActions)
                fun buildTx(units: Int): UnsignedTransaction = ConfigExecuteBuilder.transaction(
                    multisig = view.multisig.value,
                    index = view.index.value,
                    member = member.value,
                    blockhash = block.blockhash,
                    rentPayer = member.value,
                    remainingAccounts = remaining,
                    computeUnits = units,
                )

                simulateAndSizeExecute(
                    purpose = PreparedTxPurpose.V_proposal_execute,
                    snapshot = snapshot,
                    member = member,
                    block = block,
                    squadsInstructions = listOf("config_transaction_execute"),
                    preludePrograms = emptyList(),
                    heapBytes = null,
                    minUnits = EXECUTE_COMPUTE_FLOOR,
                    buildTx = ::buildTx,
                )
            }

            ProposalViewKind.V_batch -> BuildTransactionResult.Failure("Batch proposals are not supported on this device.")
        }
    }

    private suspend fun buildApproveAndExecutePreparedTx(
        snapshot: VerifiedProposalSnapshot,
        member: Address,
        block: RecentBlockhash,
    ): BuildTransactionResult {
        if (snapshot.timeLockSec != 0L) {
            return BuildTransactionResult.Failure("Approve and execute requires time lock 0.")
        }
        val view = snapshot.proposal
        return when (view.kind) {
            ProposalViewKind.V_vault -> {
                val prelude = try {
                    preludeProvider.buildOuterPrelude(snapshot)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    return BuildTransactionResult.Failure(error.message ?: "Could not build venue prelude.")
                }
                if (prelude != null && prelude.instructions.isNotEmpty()) {
                    return BuildTransactionResult.PreludeRequiresSeparateExecute
                }
                val heapBytes = DEFAULT_EXECUTE_HEAP_BYTES
                fun buildTx(units: Int): UnsignedTransaction = ApprovalExecutionBuilder.vault(
                    multisig = view.multisig.value,
                    index = view.index.value,
                    member = member.value,
                    blockhash = block.blockhash,
                    timeLockSeconds = snapshot.timeLockSec,
                    vaultTransactionData = snapshot.transactionAccountBytes,
                    lookupTables = snapshot.lookupTables,
                    computeUnits = units,
                    heapBytes = heapBytes,
                )

                simulateAndSizeExecute(
                    purpose = PreparedTxPurpose.V_proposal_vote,
                    snapshot = snapshot,
                    member = member,
                    block = block,
                    squadsInstructions = listOf("proposal_approve", "vault_transaction_execute"),
                    preludePrograms = emptyList(),
                    heapBytes = heapBytes,
                    minUnits = EXECUTE_COMPUTE_FLOOR,
                    buildTx = ::buildTx,
                )
            }

            ProposalViewKind.V_config -> {
                val remaining = spendingLimitAccounts(view.multisig.value, snapshot.configActions)
                fun buildTx(units: Int): UnsignedTransaction = ApprovalExecutionBuilder.config(
                    multisig = view.multisig.value,
                    index = view.index.value,
                    member = member.value,
                    blockhash = block.blockhash,
                    timeLockSeconds = snapshot.timeLockSec,
                    rentPayer = member.value,
                    remainingAccounts = remaining,
                    computeUnits = units,
                )

                simulateAndSizeExecute(
                    purpose = PreparedTxPurpose.V_proposal_vote,
                    snapshot = snapshot,
                    member = member,
                    block = block,
                    squadsInstructions = listOf("proposal_approve", "config_transaction_execute"),
                    preludePrograms = emptyList(),
                    heapBytes = null,
                    minUnits = EXECUTE_COMPUTE_FLOOR,
                    buildTx = ::buildTx,
                )
            }

            ProposalViewKind.V_batch -> BuildTransactionResult.Failure("Batch proposals are not supported on this device.")
        }
    }

    private suspend fun simulateAndSizeExecute(
        purpose: PreparedTxPurpose,
        snapshot: VerifiedProposalSnapshot,
        member: Address,
        block: RecentBlockhash,
        squadsInstructions: List<String>,
        preludePrograms: List<Address>,
        heapBytes: Int?,
        minUnits: Int,
        buildTx: (Int) -> UnsignedTransaction,
    ): BuildTransactionResult {
        val probe = try {
            buildTx(MAX_COMPUTE_UNITS)
        } catch (error: Exception) {
            return BuildTransactionResult.Failure(error.message ?: "Could not build execute transaction.")
        }
        val probeB64 = Base64.getEncoder().encodeToString(probe.wire)

        val simulation = try {
            runInterruptible(ioDispatcher) {
                val raw = verifiedRpc.simulate(
                    txB64 = probeB64,
                    sigVerify = false,
                    replaceRecentBlockhash = true,
                    commitment = commitment,
                )
                ContractJson.decode<SimulationResult>("SimulationResult", raw.toString())
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return BuildTransactionResult.Failure(error.message ?: "Execute simulation request failed.")
        }

        val simErr = simulation.err
        if (simErr != null) {
            val reason = classifySimulationError(simErr, simulation.logs)
            val check = SimulationCheck(
                scope = SimulationCheckScope.V_execute,
                verdict = SimulationCheckVerdict.V_contradicted,
                reason = reason,
                error = simErr,
                unitsConsumed = simulation.unitsConsumed,
                diffs = emptyList(),
            )
            return BuildTransactionResult.ExecuteSimulationFailed(check)
        }

        val used = simulation.unitsConsumed
        if (used == null || used < 1L || used > MAX_COMPUTE_UNITS.toLong()) {
            return BuildTransactionResult.Failure("Execute simulation returned no usable compute measurement.")
        }

        // Exact integer ceiling for 1.2x headroom: ceil(used * 12 / 10), clamped to [minUnits, MAX_COMPUTE_UNITS].
        val withHeadroom = ((used * 12L) + 9L) / 10L
        val finalUnits = minOf(MAX_COMPUTE_UNITS.toLong(), maxOf(withHeadroom, minUnits.toLong())).toInt()

        val finalTx = try {
            buildTx(finalUnits)
        } catch (error: Exception) {
            return BuildTransactionResult.Failure(error.message ?: "Could not build sized execute transaction.")
        }

        val view = snapshot.proposal
        val prepared = PreparedTx(
            txB64 = Base64.getEncoder().encodeToString(finalTx.wire),
            purpose = purpose,
            multisig = view.multisig,
            transactionIndex = view.index,
            feePayer = member,
            requiredSigners = finalTx.requiredSigners.map(::Address),
            squadsInstructions = squadsInstructions,
            preludePrograms = preludePrograms,
            computeUnitLimit = finalUnits.toLong(),
            heapBytes = heapBytes?.toLong(),
            lastValidBlockHeight = block.lastValidBlockHeight,
        )
        val check = SimulationCheck(
            scope = SimulationCheckScope.V_execute,
            verdict = SimulationCheckVerdict.V_confirmed,
            unitsConsumed = used,
            diffs = emptyList(),
        )
        return BuildTransactionResult.Prepared(prepared, executeCheck = check)
    }

    private fun validateAndConvertPrelude(prelude: OuterPrelude?, member: Address): List<TransactionInstruction> {
        if (prelude == null || prelude.instructions.isEmpty()) return emptyList()
        return prelude.instructions.map { ix ->
            val programId = ix.programId.value
            require(programId != SquadsPda.PROGRAM_ID && programId != ComputeBudget.PROGRAM_ID &&
                programId != Programs.SYSTEM
            ) { "Outer prelude cannot invoke Squads, ComputeBudget or System programs." }
            require(programId in SignTransactionVerifier.ALLOWED_PRELUDE_PROGRAMS) {
                "Outer prelude program $programId is not permitted."
            }
            require(ix.keys.none { it.isSigner || it.pubkey == member }) {
                "Outer prelude cannot touch the connected signer."
            }
            val data = SignCrypto.decodeCanonicalBase64(ix.dataB64)
                ?: throw IllegalArgumentException("Outer prelude instruction has invalid base64 data.")
            TransactionInstruction(
                programId = programId,
                accounts = ix.keys.map { AccountMeta(it.pubkey.value, it.isSigner, it.isWritable) },
                data = data,
            )
        }
    }

    private fun spendingLimitAccounts(multisig: String, actions: List<StoredConfigAction>): List<AccountMeta> {
        val seen = linkedMapOf<String, AccountMeta>()
        for (action in actions) {
            when (action) {
                is StoredConfigAction.AddSpendingLimit -> {
                    val pda = Pda.findProgramAddress(
                        listOf(
                            "multisig".toByteArray(Charsets.UTF_8),
                            Base58.address(multisig),
                            "spending_limit".toByteArray(Charsets.UTF_8),
                            Base58.address(action.createKey),
                        ),
                        SquadsAccounts.PROGRAM_ID,
                    ).first
                    seen.putIfAbsent(pda, AccountMeta(pda, isSigner = false, isWritable = true))
                }
                is StoredConfigAction.RemoveSpendingLimit -> {
                    seen.putIfAbsent(
                        action.spendingLimit,
                        AccountMeta(action.spendingLimit, isSigner = false, isWritable = true),
                    )
                }
                else -> Unit
            }
        }
        return seen.values.toList()
    }

    private suspend fun readVerifiedAccounts(
        addresses: List<String>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
    ): VerifiedBatchOutcome = runInterruptible(ioDispatcher) {
        try {
            val raw = verifiedRpc.readVerified(addresses, commitment = commitment, minContextSlot = minContextSlot)
            val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
            if (!result.read.match || result.read.endpoints != expectedEndpoints) {
                VerifiedBatchOutcome.Mismatch(result.read.endpoints, result.read)
            } else {
                VerifiedBatchOutcome.Success(result)
            }
        } catch (mismatch: VerificationMismatchException) {
            val read = runCatching { ContractJson.decode<VerifiedRead>("VerifiedRead", mismatch.read.toString()) }.getOrNull()
            VerifiedBatchOutcome.Mismatch(read?.endpoints ?: expectedEndpoints, read)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: RpcResponseException) {
            VerifiedBatchOutcome.Failure("RPC_ERROR", "RPC returned error ${error.code}.")
        } catch (error: RpcProtocolException) {
            VerifiedBatchOutcome.Failure("RPC_PROTOCOL", error.message ?: "Invalid RPC response.")
        } catch (error: RpcTransportException) {
            VerifiedBatchOutcome.Failure("RPC_TRANSPORT", error.message ?: "RPC transport failed.")
        } catch (error: Exception) {
            VerifiedBatchOutcome.Failure("CHAIN_ERROR", error.message ?: error.javaClass.simpleName)
        }
    }

    private suspend fun loadVerifiedLookupTables(
        tableAddresses: List<String>,
        minContextSlot: Long,
        expectedEndpoints: List<String>,
    ): LookupTablesOutcome {
        return when (val batch = readVerifiedAccounts(tableAddresses, minContextSlot, expectedEndpoints)) {
            is VerifiedBatchOutcome.Mismatch -> LookupTablesOutcome.Mismatch(batch.endpoints, batch.read)
            is VerifiedBatchOutcome.Failure -> LookupTablesOutcome.Failure(batch.code, batch.message)
            is VerifiedBatchOutcome.Success -> {
                try {
                    val tables = batch.result.accounts.mapIndexed { idx, info ->
                        val account = info
                            ?: return LookupTablesOutcome.Failure(
                                "MISSING_LOOKUP_TABLE",
                                "Lookup table ${tableAddresses[idx]} does not exist.",
                            )
                        val infoJson = ContractJson.encodeToElement(account).jsonObject
                        val decodedJson = LookupTables.decode(infoJson)
                        val table = ContractJson.decode<LookupTable>("LookupTable", decodedJson.toString())
                        AddressLookupTable(table.address.value, table.addresses.map { it.value })
                    }
                    LookupTablesOutcome.Success(tables)
                } catch (error: Exception) {
                    LookupTablesOutcome.Failure("LOOKUP_TABLE_ERROR", error.message ?: "Invalid lookup table.")
                }
            }
        }
    }

    private fun fetchBlockhash(): RecentBlockhash {
        val agreed = when (val heights = verifiedRpc.readVerifiedHeights(commitment = commitment)) {
            is AgreedHeightsDecision.Agreed -> heights
            is AgreedHeightsDecision.Unknown -> throw RpcProtocolException(
                "Could not verify current block height across both endpoints: ${heights.detail}",
            )
        }
        val primaryBlock = parseBlockhashResponse(primaryRpc.getLatestBlockhash(commitment = commitment))
        val secondaryBlock = parseBlockhashResponse(secondaryRpc.getLatestBlockhash(commitment = commitment))

        validateBlockhashAgainstHeight("Primary", primaryBlock, agreed.first)
        validateBlockhashAgainstHeight("Secondary", secondaryBlock, agreed.second)

        if (abs(primaryBlock.slot - secondaryBlock.slot) > MAX_SLOT_GAP) {
            throw RpcProtocolException(
                "RPC blockhash context slots differ by more than $MAX_SLOT_GAP: " +
                    "${primaryBlock.slot} vs ${secondaryBlock.slot}",
            )
        }
        if (abs(primaryBlock.lastValidBlockHeight - secondaryBlock.lastValidBlockHeight) > MAX_SLOT_GAP) {
            throw RpcProtocolException(
                "RPC lastValidBlockHeight values differ by more than $MAX_SLOT_GAP: " +
                    "${primaryBlock.lastValidBlockHeight} vs ${secondaryBlock.lastValidBlockHeight}",
            )
        }
        val (earlier, later) = if (primaryBlock.slot <= secondaryBlock.slot) {
            primaryBlock to secondaryBlock
        } else {
            secondaryBlock to primaryBlock
        }
        val deltaSlot = later.slot - earlier.slot
        val deltaLastValid = later.lastValidBlockHeight - earlier.lastValidBlockHeight
        if (deltaLastValid < -BLOCKHASH_HEIGHT_JITTER || deltaLastValid > deltaSlot + BLOCKHASH_HEIGHT_JITTER) {
            throw RpcProtocolException(
                "RPC lastValidBlockHeight progression ($deltaLastValid) is inconsistent with slot gap ($deltaSlot)",
            )
        }

        val minRemainingValid =
            agreed.maxHeight + PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS - BLOCKHASH_REMAINING_TOLERANCE

        if (primaryBlock.blockhash == secondaryBlock.blockhash) {
            if (primaryBlock.lastValidBlockHeight != secondaryBlock.lastValidBlockHeight) {
                throw RpcProtocolException(
                    "RPC endpoints disagree on lastValidBlockHeight for blockhash ${primaryBlock.blockhash}: " +
                        "${primaryBlock.lastValidBlockHeight} vs ${secondaryBlock.lastValidBlockHeight}",
                )
            }
            if (primaryBlock.lastValidBlockHeight < minRemainingValid) {
                throw RpcProtocolException(
                    "Agreed lastValidBlockHeight ${primaryBlock.lastValidBlockHeight} is outside " +
                        "protocol validity window for current height ${agreed.maxHeight}",
                )
            }
            return RecentBlockhash(primaryBlock.blockhash, primaryBlock.lastValidBlockHeight)
        }

        if (primaryBlock.lastValidBlockHeight >= minRemainingValid &&
            isBlockhashValidOnEndpoint(secondaryUri, primaryBlock.blockhash, agreed.second.slot)
        ) {
            val agreedLastValid = maxOf(
                primaryBlock.lastValidBlockHeight,
                agreed.maxHeight + PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS,
            )
            return RecentBlockhash(primaryBlock.blockhash, agreedLastValid)
        }

        if (secondaryBlock.lastValidBlockHeight >= minRemainingValid &&
            isBlockhashValidOnEndpoint(primaryUri, secondaryBlock.blockhash, agreed.first.slot)
        ) {
            val agreedLastValid = maxOf(
                secondaryBlock.lastValidBlockHeight,
                agreed.maxHeight + PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS,
            )
            return RecentBlockhash(secondaryBlock.blockhash, agreedLastValid)
        }

        throw RpcProtocolException(
            "RPC endpoints disagree on recent blockhash (${primaryBlock.blockhash} vs ${secondaryBlock.blockhash})",
        )
    }

    private fun parseBlockhashResponse(raw: JsonObject): EndpointBlockhash {
        val blockhash = raw.getValue("blockhash").jsonPrimitive.content
        val lastValid = raw.getValue("lastValidBlockHeight").jsonPrimitive.longOrNull
            ?: throw RpcProtocolException("Missing lastValidBlockHeight")
        val slot = raw.getValue("slot").jsonPrimitive.longOrNull
            ?: throw RpcProtocolException("Missing blockhash context slot")
        if (lastValid < 0L || slot < 0L) {
            throw RpcProtocolException("Negative blockhash metadata")
        }
        return EndpointBlockhash(blockhash = blockhash, lastValidBlockHeight = lastValid, slot = slot)
    }

    private fun validateBlockhashAgainstHeight(
        label: String,
        block: EndpointBlockhash,
        heightReading: EndpointHeightReading,
    ) {
        val slotLag = (heightReading.slot - block.slot).coerceAtLeast(0L)
        val slotAdvance = (block.slot - heightReading.slot).coerceAtLeast(0L)
        if (slotLag > NON_ATOMIC_SLOT_JITTER) {
            throw RpcProtocolException(
                "$label blockhash context slot ${block.slot} regressed behind verified slot ${heightReading.slot}",
            )
        }
        if (slotAdvance > MAX_SLOT_GAP) {
            throw RpcProtocolException(
                "$label blockhash context slot ${block.slot} jumped ahead of verified slot ${heightReading.slot}",
            )
        }
        val minExpected = heightReading.blockHeight - slotLag +
            PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS - BLOCKHASH_HEIGHT_JITTER
        val maxExpected = heightReading.blockHeight + slotAdvance +
            PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS + BLOCKHASH_HEIGHT_JITTER
        if (block.lastValidBlockHeight < minExpected || block.lastValidBlockHeight > maxExpected) {
            throw RpcProtocolException(
                "$label lastValidBlockHeight ${block.lastValidBlockHeight} is outside verified protocol " +
                    "window (${minExpected}..$maxExpected for height ${heightReading.blockHeight})",
            )
        }
    }

    private fun isBlockhashValidOnEndpoint(
        uri: URI,
        blockhash: String,
        verifiedSlot: Long,
    ): Boolean {
        Base58.address(blockhash)
        val id = blockhashRequestIds.incrementAndGet()
        val request = buildJsonObject {
            put("jsonrpc", JsonPrimitive("2.0"))
            put("id", JsonPrimitive(id))
            put("method", JsonPrimitive("isBlockhashValid"))
            put(
                "params",
                JsonArray(
                    listOf(
                        JsonPrimitive(blockhash),
                        buildJsonObject { put("commitment", JsonPrimitive(commitment)) },
                    ),
                ),
            )
        }
        val rawReply = rpcTransport.post(uri, request.toString())
        val reply = try {
            ContractJson.codec.parseToJsonElement(rawReply).jsonObject
        } catch (_: Exception) {
            throw RpcProtocolException("Invalid JSON from isBlockhashValid")
        }
        if (reply["jsonrpc"] != JsonPrimitive("2.0") || reply["id"] != JsonPrimitive(id)) {
            throw RpcProtocolException("isBlockhashValid RPC envelope mismatch")
        }
        if (reply.containsKey("error") == reply.containsKey("result")) {
            throw RpcProtocolException("isBlockhashValid must return exactly one result or error")
        }
        if (reply.containsKey("error")) {
            throw RpcProtocolException("isBlockhashValid returned an RPC error")
        }
        val result = reply["result"] as? JsonObject
            ?: throw RpcProtocolException("isBlockhashValid result must be an object")
        val context = result["context"] as? JsonObject
            ?: throw RpcProtocolException("isBlockhashValid missing context")
        val slot = (context["slot"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
            ?: throw RpcProtocolException("isBlockhashValid missing context slot")
        if (slot < 0L || slot > MAX_SAFE_BLOCK_HEIGHT ||
            slot < verifiedSlot - NON_ATOMIC_SLOT_JITTER ||
            slot - verifiedSlot > MAX_SLOT_GAP
        ) {
            throw RpcProtocolException("isBlockhashValid slot $slot is inconsistent with verified slot $verifiedSlot")
        }
        val valuePrim = result["value"] as? JsonPrimitive
            ?: throw RpcProtocolException("isBlockhashValid value must be a boolean")
        if (valuePrim.isString) {
            throw RpcProtocolException("isBlockhashValid value must be a boolean")
        }
        return valuePrim.booleanOrNull
            ?: throw RpcProtocolException("isBlockhashValid value must be a boolean")
    }

    private fun previousHeightsFor(signature: Sig): MutableMap<String, EndpointHeightReading> {
        if (previousHeightsBySignature.size > MAX_TRACKED_SIGNATURES && !previousHeightsBySignature.containsKey(signature)) {
            previousHeightsBySignature.clear()
        }
        return previousHeightsBySignature.computeIfAbsent(signature) { linkedMapOf() }
    }

    private fun fetchBothSignatureStatuses(signature: Sig): Pair<SignatureStatus?, SignatureStatus?> {
        val (rawFirst, rawSecond) = verifiedRpc.readVerifiedSignatureStatus(signature.value, commitment = commitment)
        val first = if (rawFirst is JsonNull) null else ContractJson.decode<SignatureStatus>("SignatureStatus", rawFirst.toString())
        val second = if (rawSecond is JsonNull) null else ContractJson.decode<SignatureStatus>("SignatureStatus", rawSecond.toString())
        return first to second
    }

    private fun evaluateBothStatuses(
        signature: Sig,
        first: SignatureStatus?,
        second: SignatureStatus?,
    ): StatusPairEvaluation {
        if (first == null && second == null) return StatusPairEvaluation.BothMissing
        if (first == null || second == null) {
            val observed = first ?: second!!
            return if (observed.signature == signature && observed.confirmationStatus == Commitment.V_finalized) {
                StatusPairEvaluation.SingleFinalized(observed)
            } else {
                StatusPairEvaluation.Undecided
            }
        }
        if (first.signature != signature || second.signature != signature) {
            return StatusPairEvaluation.Undecided
        }
        val firstFinal = first.confirmationStatus == Commitment.V_confirmed ||
            first.confirmationStatus == Commitment.V_finalized
        val secondFinal = second.confirmationStatus == Commitment.V_confirmed ||
            second.confirmationStatus == Commitment.V_finalized
        if (!firstFinal || !secondFinal || first.slot != second.slot) {
            return StatusPairEvaluation.Undecided
        }
        return when {
            first.err == null && second.err == null ->
                StatusPairEvaluation.Decided(SignatureCheckResult.Landed(first))
            first.err != null && second.err != null ->
                StatusPairEvaluation.Decided(SignatureCheckResult.FailedOnChain(SignRules.NETWORK_REFUSED_MESSAGE, first))
            else -> StatusPairEvaluation.Undecided
        }
    }

    private sealed interface StatusPairEvaluation {
        data class Decided(val result: SignatureCheckResult) : StatusPairEvaluation
        data object BothMissing : StatusPairEvaluation
        data class SingleFinalized(val status: SignatureStatus) : StatusPairEvaluation
        data object Undecided : StatusPairEvaluation
    }

    private fun snapshotFromMultisig(
        account: MultisigAccount,
        multisig: Address,
        spendingLimits: List<SpendingLimitView>,
    ): SquadronSnapshot {
        val vaultIndexes = (listOf(0) + spendingLimits.map { it.vaultIndex.toInt() }).distinct().sorted()
        return SquadronSnapshot(
            multisig = multisig,
            createKey = Address(account.createKey),
            configAuthority = account.configAuthority.takeUnless { it == Programs.SYSTEM }?.let(::Address),
            threshold = account.threshold.toLong(),
            timeLockSec = account.timeLock,
            transactionIndex = U64(account.transactionIndex),
            staleTransactionIndex = U64(account.staleTransactionIndex),
            rentCollector = account.rentCollector?.let(::Address),
            members = account.members.map { m ->
                Member(
                    key = Address(m.key),
                    initiate = (m.permissions.mask and 1) != 0,
                    vote = (m.permissions.mask and 2) != 0,
                    execute = (m.permissions.mask and 4) != 0,
                    kind = MemberKind.V_human,
                )
            },
            vaults = vaultIndexes.map { idx ->
                SquadronSnapshotVaultsItem(
                    index = idx.toLong(),
                    address = Address(SquadsPda.vault(multisig.value, idx).pubkey),
                )
            },
            spendingLimits = spendingLimits,
            slot = 0L,
        )
    }

    private data class EndpointBlockhash(
        val blockhash: String,
        val lastValidBlockHeight: Long,
        val slot: Long,
    )

    private data class RecentBlockhash(val blockhash: String, val lastValidBlockHeight: Long)

    private sealed interface VerifiedBatchOutcome {
        data class Success(val result: ReadVerifiedResult) : VerifiedBatchOutcome
        data class Mismatch(val endpoints: List<String>, val read: VerifiedRead?) : VerifiedBatchOutcome
        data class Failure(val code: String, val message: String) : VerifiedBatchOutcome
    }

    private sealed interface LookupTablesOutcome {
        data class Success(val tables: List<AddressLookupTable>) : LookupTablesOutcome
        data class Mismatch(val endpoints: List<String>, val read: VerifiedRead?) : LookupTablesOutcome
        data class Failure(val code: String, val message: String) : LookupTablesOutcome
    }

    companion object {
        const val VOTE_COMPUTE_FLOOR: Int = 50_000
        const val EXECUTE_COMPUTE_FLOOR: Int = 300_000
        const val MAX_COMPUTE_UNITS: Int = 1_400_000
        const val DEFAULT_EXECUTE_HEAP_BYTES: Int = 262_144
        const val PROTOCOL_BLOCKHASH_VALIDITY_BLOCKS: Long = 150L
        const val BLOCKHASH_HEIGHT_JITTER: Long = NON_ATOMIC_SLOT_JITTER
        const val BLOCKHASH_REMAINING_TOLERANCE: Long = 32L
        const val MAX_BLOCKHASH_HEIGHT_AHEAD: Long = 300L
        private const val MAX_SAFE_BLOCK_HEIGHT: Long = 9_007_199_254_740_991L
        private const val MAX_TRACKED_SIGNATURES: Int = 64

        /** Default chaincore decoder registry covering core, Jupiter Perps, Jupiter Swap and Percolator. */
        fun defaultSigningDecoderRegistry(): DecoderRegistry =
            createExtraDecoderRegistry().registerPercolator()

        /** Maps raw simulation errors and logs to contract [SimReason]. */
        fun classifySimulationError(err: String, logs: List<String>): SimReason {
            val customCode = Regex("\"Custom\"\\s*:\\s*(\\d+)").find(err)?.groupValues?.get(1)?.toIntOrNull()
            val combined = (listOf(err) + logs).joinToString("\n").lowercase()
            return when {
                customCode == 6015 -> SimReason.V_notFilledYet
                customCode == 600 -> SimReason.V_venueRefusesFill
                customCode == 6009 || "timelock" in combined || "time lock" in combined -> SimReason.V_locked
                "slippage" in combined || "price limit" in combined || "price band" in combined ||
                    "exceeded" in combined && "price" in combined -> SimReason.V_priceBandPassed
                "stale" in combined && ("oracle" in combined || "price" in combined || "feed" in combined) ->
                    SimReason.V_staleOracle
                "insufficient" in combined && ("funds" in combined || "lamports" in combined || "balance" in combined) ->
                    SimReason.V_insufficientFunds
                else -> SimReason.V_programError
            }
        }
    }
}

/**
 * Two-endpoint verified Jupiter Perps keeper settlement tracker matching
 * `packages/venue-jupiter/src/write/settlement.ts` and `accounts.ts`.
 */
class LiveJupiterSettlementTracker(
    private val verifiedRpc: SolanaRpc,
    private val commitment: String = "confirmed",
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : SettlementTracker {

    private data class PendingObservation(
        val sizeUsdRaw: BigInteger,
        val updatedAtSec: BigInteger,
        val openedAtSec: BigInteger,
        val deltaUsdRaw: BigInteger,
        val entire: Boolean,
        val owner: String,
        val custody: String,
        val side: Side,
        var slot: Long,
        var terminal: Settlement? = null,
    )

    private val observations = ConcurrentHashMap<String, PendingObservation>()

    override suspend fun captureBaseline(snapshot: VerifiedProposalSnapshot): SettlementBaseline? {
        val parsed = extractJupiterAction(snapshot) ?: return null
        return runInterruptible(ioDispatcher) {
            try {
                val raw = verifiedRpc.readVerified(listOf(parsed.position.value), commitment = commitment)
                val result = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
                if (!result.read.match) return@runInterruptible null
                val account = result.accounts.single()
                val slot = result.read.accounts.single().slot
                if (account == null) {
                    SettlementBaseline(
                        slot = slot,
                        position = parsed.position,
                        existed = false,
                        owner = null,
                        sizeUsdRaw = BigInteger.ZERO,
                        updatedAtSec = null,
                    )
                } else {
                    val pos = decodePosition(account) ?: return@runInterruptible null
                    if (pos.side != parsed.side || pos.custody != parsed.custody || pos.collateralCustody != parsed.collateralCustody) {
                        return@runInterruptible null
                    }
                    SettlementBaseline(
                        slot = maxOf(slot, account.slot),
                        position = parsed.position,
                        existed = true,
                        owner = Address(pos.owner),
                        sizeUsdRaw = pos.sizeUsdRaw,
                        updatedAtSec = pos.updatedAtSec,
                    )
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        }
    }

    override suspend fun checkSettlement(
        snapshot: VerifiedProposalSnapshot,
        executeSignature: Sig,
        executeSlot: Long,
        baseline: SettlementBaseline?,
        nowMs: Long,
    ): Settlement {
        val parsed = extractJupiterAction(snapshot)
            ?: return SettlementFailed(code = "INVALID_ACTION", retryable = false)
        val cacheKey = "${verifiedRpc.endpoint}:${executeSignature.value}:${parsed.request.value}"
        val existing = observations[cacheKey]
        existing?.terminal?.let { return it }

        val minSlot = maxOf(executeSlot, existing?.slot ?: 0L)
        val verified = try {
            runInterruptible(ioDispatcher) {
                val raw = verifiedRpc.readVerified(
                    addresses = listOf(parsed.request.value, parsed.position.value, POOL),
                    commitment = commitment,
                    minContextSlot = minSlot,
                )
                ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
            }
        } catch (_: VerificationMismatchException) {
            return SettlementFailed(code = "SETTLEMENT_ENDPOINT_MISMATCH", retryable = true)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            return SettlementFailed(code = "SETTLEMENT_RPC_ERROR", retryable = true)
        }

        if (!verified.read.match || verified.read.endpoints.size != 2 ||
            verified.read.endpoints[0] == verified.read.endpoints[1]
        ) {
            return SettlementFailed(code = "SETTLEMENT_ENDPOINT_MISMATCH", retryable = true)
        }

        val requestAccount = verified.accounts[0]
        val positionAccount = verified.accounts[1]
        val poolAccount = verified.accounts[2]

        val position = if (positionAccount != null) {
            decodePosition(positionAccount)
                ?: return SettlementFailed(code = "INVALID_SETTLEMENT_ACCOUNT", retryable = false)
        } else {
            null
        }
        if (position != null && (position.side != parsed.side ||
                position.custody != parsed.custody ||
                position.collateralCustody != parsed.collateralCustody ||
                (existing != null && (position.owner != existing.owner || position.custody != existing.custody)) ||
                (baseline?.owner != null && position.owner != baseline.owner.value))
        ) {
            return SettlementFailed(code = "POSITION_MISMATCH", retryable = false)
        }

        val readSlot = maxOf(minSlot, verified.read.accounts.maxOfOrNull { it.slot } ?: 0L)

        if (requestAccount != null) {
            val req = decodeRequest(requestAccount)
                ?: return SettlementFailed(code = "INVALID_SETTLEMENT_ACCOUNT", retryable = false)
            if (req.position != parsed.position.value || req.increase != parsed.increase || req.side != parsed.side) {
                return SettlementFailed(code = "REQUEST_MISMATCH", retryable = false)
            }
            val lifetimeSec = poolAccount?.let(::decodeRequestLifetimeSec)
                ?: return SettlementFailed(code = "POOL_UNAVAILABLE", retryable = true)
            val expiresAtMs = req.openedAtSec.add(lifetimeSec).multiply(BigInteger.valueOf(1000L))
            if (expiresAtMs > BigInteger.valueOf(Long.MAX_VALUE)) {
                return SettlementFailed(code = "INVALID_REQUEST_TIME", retryable = false)
            }
            if (req.executed) {
                return recordTerminal(cacheKey, existing, SettlementFilled(), readSlot, parsed)
            }
            if (existing == null && position != null) {
                observations[cacheKey] = PendingObservation(
                    sizeUsdRaw = position.sizeUsdRaw,
                    updatedAtSec = position.updatedAtSec,
                    openedAtSec = req.openedAtSec,
                    deltaUsdRaw = req.sizeUsdDelta,
                    entire = req.entire == true,
                    owner = req.owner,
                    custody = req.custody,
                    side = req.side,
                    slot = readSlot,
                )
            } else if (existing != null) {
                if (req.openedAtSec != existing.openedAtSec ||
                    req.sizeUsdDelta != existing.deltaUsdRaw ||
                    (req.entire == true) != existing.entire
                ) {
                    return SettlementFailed(code = "REQUEST_CHANGED", retryable = false)
                }
                existing.slot = maxOf(existing.slot, readSlot)
            }
            return if (nowMs >= expiresAtMs.toLong()) {
                SettlementRefundPending(request = parsed.request)
            } else {
                SettlementPending(request = parsed.request, expiresAt = expiresAtMs.toLong())
            }
        }

        // Request account is gone: decide conclusively from prior observation or pre-execute baseline.
        if (existing != null) {
            val currentSize = position?.sizeUsdRaw ?: BigInteger.ZERO
            val expectedSize = when {
                parsed.increase -> existing.sizeUsdRaw.add(existing.deltaUsdRaw)
                existing.entire -> BigInteger.ZERO
                else -> existing.sizeUsdRaw.subtract(existing.deltaUsdRaw)
            }
            if (currentSize == expectedSize &&
                (if (position != null) {
                    position.updatedAtSec >= existing.openedAtSec && position.updatedAtSec > existing.updatedAtSec
                } else {
                    !parsed.increase && existing.entire
                })
            ) {
                return recordTerminal(cacheKey, existing, SettlementFilled(), readSlot, parsed)
            }
            if (position != null && currentSize == existing.sizeUsdRaw && position.updatedAtSec == existing.updatedAtSec) {
                return recordTerminal(
                    cacheKey,
                    existing,
                    SettlementRefunded(reason = "Request closed without changing the position"),
                    readSlot,
                    parsed,
                )
            }
            return SettlementFailed(code = "SETTLEMENT_NOT_YET_OBSERVED", retryable = true)
        }

        if (baseline != null && baseline.position == parsed.position) {
            val currentSize = position?.sizeUsdRaw ?: BigInteger.ZERO
            val expectedSize = when {
                parsed.increase -> baseline.sizeUsdRaw.add(parsed.expectedDeltaUsdRaw)
                parsed.entire -> BigInteger.ZERO
                else -> baseline.sizeUsdRaw.subtract(parsed.expectedDeltaUsdRaw)
            }
            if (parsed.increase) {
                if (position != null && currentSize == expectedSize && expectedSize > baseline.sizeUsdRaw &&
                    (baseline.updatedAtSec == null && position.updatedAtSec > BigInteger.ZERO ||
                        baseline.updatedAtSec != null && position.updatedAtSec > baseline.updatedAtSec)
                ) {
                    return recordTerminal(cacheKey, null, SettlementFilled(), readSlot, parsed)
                }
                if (!baseline.existed && position != null &&
                    position.sizeUsdRaw == BigInteger.ZERO && position.updatedAtSec == BigInteger.ZERO
                ) {
                    return recordTerminal(
                        cacheKey,
                        null,
                        SettlementRefunded(reason = "Request closed without changing the position"),
                        readSlot,
                        parsed,
                    )
                }
                if (baseline.existed && position != null &&
                    position.sizeUsdRaw == baseline.sizeUsdRaw && position.updatedAtSec == baseline.updatedAtSec
                ) {
                    return recordTerminal(
                        cacheKey,
                        null,
                        SettlementRefunded(reason = "Request closed without changing the position"),
                        readSlot,
                        parsed,
                    )
                }
            } else {
                if (baseline.sizeUsdRaw > BigInteger.ZERO && expectedSize >= BigInteger.ZERO &&
                    currentSize == expectedSize && currentSize < baseline.sizeUsdRaw &&
                    (if (position == null) parsed.entire
                    else baseline.updatedAtSec == null || position.updatedAtSec >= baseline.updatedAtSec)
                ) {
                    return recordTerminal(cacheKey, null, SettlementFilled(), readSlot, parsed)
                }
                if (baseline.existed && position != null &&
                    position.sizeUsdRaw == baseline.sizeUsdRaw && position.updatedAtSec == baseline.updatedAtSec
                ) {
                    return recordTerminal(
                        cacheKey,
                        null,
                        SettlementRefunded(reason = "Request closed without changing the position"),
                        readSlot,
                        parsed,
                    )
                }
            }
        }

        return SettlementFailed(code = "SETTLEMENT_NOT_YET_OBSERVED", retryable = true)
    }

    private fun recordTerminal(
        cacheKey: String,
        existing: PendingObservation?,
        terminal: Settlement,
        slot: Long,
        parsed: ParsedJupiterAction,
    ): Settlement {
        val next = existing?.copy(slot = maxOf(existing.slot, slot), terminal = terminal)
            ?: PendingObservation(
                sizeUsdRaw = BigInteger.ZERO,
                updatedAtSec = BigInteger.ZERO,
                openedAtSec = BigInteger.ZERO,
                deltaUsdRaw = BigInteger.ZERO,
                entire = parsed.entire,
                owner = "",
                custody = parsed.custody,
                side = parsed.side,
                slot = slot,
                terminal = terminal,
            )
        observations[cacheKey] = next
        return terminal
    }

    private data class ParsedJupiterAction(
        val position: Address,
        val request: Address,
        val custody: String,
        val collateralCustody: String,
        val side: Side,
        val increase: Boolean,
        val entire: Boolean,
        val expectedDeltaUsdRaw: BigInteger,
    )

    private fun extractJupiterAction(snapshot: VerifiedProposalSnapshot): ParsedJupiterAction? {
        val actions = snapshot.proposal.actions.filter { action ->
            (action is DecodedActionPerpOpen && action.venue == VenueId.V_jupiter) ||
                (action is DecodedActionPerpClose && action.venue == VenueId.V_jupiter)
        }
        if (actions.size != 1) return null
        val counterLe = u64LeBytes(BigInteger(snapshot.proposal.index.value))
        return when (val action = actions.single()) {
            is DecodedActionPerpOpen -> {
                val custody = CUSTODIES[action.market.removeSuffix("-PERP")] ?: return null
                val collateralCustody = if (action.side == Side.V_short) USDC_CUSTODY else custody
                val delta = action.sizeUsd?.value?.let { exactToAtoms(it, 6) } ?: return null
                if (delta <= BigInteger.ZERO) return null
                val requestPda = deriveRequestPda(action.account.value, counterLe, increase = true)
                ParsedJupiterAction(
                    position = action.account,
                    request = Address(requestPda),
                    custody = custody,
                    collateralCustody = collateralCustody,
                    side = action.side,
                    increase = true,
                    entire = false,
                    expectedDeltaUsdRaw = delta,
                )
            }
            is DecodedActionPerpClose -> {
                val custody = CUSTODIES[action.market.removeSuffix("-PERP")] ?: return null
                val collateralCustody = if (action.side == Side.V_short) USDC_CUSTODY else custody
                val entire = action.sizeUsd == null
                val delta = if (entire) BigInteger.ZERO else exactToAtoms(action.sizeUsd!!.value, 6) ?: return null
                if (!entire && delta <= BigInteger.ZERO) return null
                val requestPda = deriveRequestPda(action.account.value, counterLe, increase = false)
                ParsedJupiterAction(
                    position = action.account,
                    request = Address(requestPda),
                    custody = custody,
                    collateralCustody = collateralCustody,
                    side = action.side,
                    increase = false,
                    entire = entire,
                    expectedDeltaUsdRaw = delta,
                )
            }
            else -> null
        }
    }

    private data class DecodedPosition(
        val owner: String,
        val custody: String,
        val collateralCustody: String,
        val side: Side,
        val sizeUsdRaw: BigInteger,
        val updatedAtSec: BigInteger,
    )

    private fun decodePosition(account: AccountInfo): DecodedPosition? {
        val b = checkedAccountBytes(account, POSITION_DISC, 210) ?: return null
        val side = when (b[152].toInt() and 0xff) {
            1 -> Side.V_long
            2 -> Side.V_short
            else -> return null
        }
        val owner = Base58.encode(b.copyOfRange(8, 40))
        val pool = Base58.encode(b.copyOfRange(40, 72))
        val custody = Base58.encode(b.copyOfRange(72, 104))
        val collateral = Base58.encode(b.copyOfRange(104, 136))
        if (pool != POOL) return null
        val expectedPda = derivePositionPda(owner, custody, collateral, side)
        if (expectedPda != account.address.value) return null
        val updatedAt = i64Le(b, 144)
        val sizeUsdRaw = u64Le(b, 161)
        return DecodedPosition(owner, custody, collateral, side, sizeUsdRaw, updatedAt)
    }

    private data class DecodedRequest(
        val owner: String,
        val custody: String,
        val position: String,
        val openedAtSec: BigInteger,
        val sizeUsdDelta: BigInteger,
        val increase: Boolean,
        val side: Side,
        val entire: Boolean?,
        val executed: Boolean,
    )

    private fun decodeRequest(account: AccountInfo): DecodedRequest? {
        val b = checkedAccountBytes(account, REQUEST_DISC, 208) ?: return null
        val owner = Base58.encode(b.copyOfRange(8, 40))
        val pool = Base58.encode(b.copyOfRange(40, 72))
        val custody = Base58.encode(b.copyOfRange(72, 104))
        val position = Base58.encode(b.copyOfRange(104, 136))
        if (pool != POOL) return null
        var pos = 168

        fun take(n: Int): ByteArray? {
            if (n < 0 || pos + n > b.size) return null
            return b.copyOfRange(pos, pos + n).also { pos += n }
        }

        fun byte(): Int? = take(1)?.get(0)?.toInt()?.and(0xff)
        fun bool(): Boolean? = when (byte()) {
            0 -> false
            1 -> true
            else -> null
        }

        fun u64(): BigInteger? = take(8)?.let { BigInteger(1, it.reversedArray()) }
        fun i64(): BigInteger? = take(8)?.let { BigInteger(it.reversedArray()) }
        fun <T> option(read: () -> T?): Pair<Boolean, T?>? = when (byte()) {
            0 -> true to null
            1 -> read()?.let { true to it }
            else -> null
        }

        val opened = i64() ?: return null
        i64() ?: return null // updated
        val sizeUsdDelta = u64() ?: return null
        u64() ?: return null // collateralDelta
        val change = byte() ?: return null
        val requestType = byte() ?: return null
        val sideTag = byte() ?: return null
        option(::u64) ?: return null // priceSlippage
        option(::u64) ?: return null // jupiterMinimumOut
        option(::u64) ?: return null // preSwapAmount
        option(::u64) ?: return null // triggerPrice
        option(::bool) ?: return null // triggerAboveThreshold
        val entire = option(::bool)?.second
        val executed = bool() ?: return null
        val counter = u64() ?: return null
        byte() ?: return null // bump
        option { take(32) } ?: return null // referral

        if (change !in 1..2 || requestType != 0 || sideTag !in 1..2 || opened < BigInteger.ZERO) return null
        val increase = change == 1
        val expectedPda = deriveRequestPda(position, u64LeBytes(counter), increase)
        if (expectedPda != account.address.value) return null
        val side = if (sideTag == 1) Side.V_long else Side.V_short
        return DecodedRequest(owner, custody, position, opened, sizeUsdDelta, increase, side, entire, executed)
    }

    private fun decodeRequestLifetimeSec(account: AccountInfo): BigInteger? {
        val b = checkedAccountBytes(account, POOL_DISC, 16) ?: return null
        var pos = 8
        fun u32(): Int? {
            if (pos + 4 > b.size) return null
            val v = (b[pos].toLong() and 0xff) or
                ((b[pos + 1].toLong() and 0xff) shl 8) or
                ((b[pos + 2].toLong() and 0xff) shl 16) or
                ((b[pos + 3].toLong() and 0xff) shl 24)
            pos += 4
            return if (v in 0L..b.size.toLong()) v.toInt() else null
        }
        val nameLen = u32() ?: return null
        if (pos + nameLen > b.size) return null
        pos += nameLen
        val custodies = u32() ?: return null
        val skip = custodies.toLong() * 32L + 16L + 40L + 72L + 24L
        if (pos + skip + 8L > b.size.toLong()) return null
        pos += skip.toInt()
        val seconds = i64Le(b, pos)
        return seconds.takeIf { it > BigInteger.ZERO }
    }

    private fun checkedAccountBytes(account: AccountInfo, discriminator: ByteArray, minSize: Int): ByteArray? {
        if (account.owner.value != JupiterRequests.PROGRAM || account.executable) return null
        val bytes = SignCrypto.decodeCanonicalBase64(account.dataB64) ?: return null
        if (bytes.size < minSize) return null
        for (i in 0 until 8) {
            if (bytes[i] != discriminator[i]) return null
        }
        return bytes
    }

    private fun u64Le(b: ByteArray, offset: Int): BigInteger =
        BigInteger(1, b.copyOfRange(offset, offset + 8).reversedArray())

    private fun i64Le(b: ByteArray, offset: Int): BigInteger =
        BigInteger(b.copyOfRange(offset, offset + 8).reversedArray())

    private fun exactToAtoms(value: String, decimals: Int): BigInteger? {
        if (!Regex("^(0|[1-9][0-9]*)(\\.[0-9]+)?$").matches(value)) return null
        val parts = value.split('.')
        val whole = BigInteger(parts[0])
        val fracRaw = parts.getOrElse(1) { "" }
        if (fracRaw.length > decimals && fracRaw.substring(decimals).any { it != '0' }) return null
        val fracPadded = fracRaw.take(decimals).padEnd(decimals, '0')
        val scale = BigInteger.TEN.pow(decimals)
        return whole.multiply(scale).add(if (fracPadded.isEmpty()) BigInteger.ZERO else BigInteger(fracPadded))
    }

    companion object {
        const val POOL: String = "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq"
        const val USDC_CUSTODY: String = "G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa"

        val CUSTODIES: Map<String, String> = mapOf(
            "SOL" to "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
            "BTC" to "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm",
            "ETH" to "AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn",
        )

        val POSITION_DISC: ByteArray = byteArrayOf(
            170.toByte(), 188.toByte(), 143.toByte(), 228.toByte(), 122, 64, 247.toByte(), 208.toByte(),
        )
        val REQUEST_DISC: ByteArray = byteArrayOf(
            12, 38, 250.toByte(), 199.toByte(), 46, 154.toByte(), 32, 216.toByte(),
        )
        val POOL_DISC: ByteArray = byteArrayOf(
            241.toByte(), 154.toByte(), 109, 4, 17, 177.toByte(), 109, 188.toByte(),
        )

        fun u64LeBytes(value: BigInteger): ByteArray {
            require(value >= BigInteger.ZERO && value.bitLength() <= 64) { "Value outside u64" }
            val out = ByteArray(8)
            var rem = value
            for (i in 0 until 8) {
                out[i] = rem.and(BigInteger.valueOf(0xff)).toByte()
                rem = rem.shiftRight(8)
            }
            return out
        }

        fun derivePositionPda(owner: String, custody: String, collateral: String, side: Side): String =
            Pda.findProgramAddress(
                listOf(
                    "position".toByteArray(Charsets.UTF_8),
                    Base58.address(owner),
                    Base58.address(POOL),
                    Base58.address(custody),
                    Base58.address(collateral),
                    byteArrayOf(if (side == Side.V_long) 1 else 2),
                ),
                JupiterRequests.PROGRAM,
            ).first

        fun deriveRequestPda(position: String, counterLe: ByteArray, increase: Boolean): String =
            Pda.findProgramAddress(
                listOf(
                    "position_request".toByteArray(Charsets.UTF_8),
                    Base58.address(position),
                    counterLe,
                    byteArrayOf(if (increase) 1 else 2),
                ),
                JupiterRequests.PROGRAM,
            ).first
    }
}
