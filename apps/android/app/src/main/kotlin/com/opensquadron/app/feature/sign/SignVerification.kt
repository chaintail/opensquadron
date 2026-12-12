package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.MAX_TRANSACTION_BYTES
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.VerifierVerdict
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SquadsPda

/**
 * A proposal read from two independent RPC endpoints, validated against locally derived Squads
 * PDAs, and decoded natively on this device.
 */
class VerifiedProposalSnapshot(
    val proposal: ProposalView,
    val voters: List<Address>,
    val executors: List<Address>,
    val timeLockSec: Long,
    val slot: Long,
    payload: ByteArray,
    transactionAccountBytes: ByteArray,
    val lookupTables: List<AddressLookupTable> = emptyList(),
    val configActions: List<StoredConfigAction> = emptyList(),
    val chainNowMs: Long,
    val readAtLocalMs: Long,
    members: List<Address> = voters + executors,
) {
    /** Squads drops departed members’ cancellation votes on the next cancellation ballot.
     * A continuing member's prior ballot remains even when their Vote permission changed. */
    val members = members.toSet()
    val cancellationVotes get() = proposal.cancelled.distinct().count { it in members }

    private val payloadBytes: ByteArray = payload.copyOf()
    private val accountBytes: ByteArray = transactionAccountBytes.copyOf()

    /** The canonical bytes decoded and shown to the user; hashed into [SignIntent.payloadHash]. */
    val payload: ByteArray get() = payloadBytes.copyOf()

    /** Raw verified Squads transaction account bytes (VaultTransaction or ConfigTransaction). */
    val transactionAccountBytes: ByteArray get() = accountBytes.copyOf()

    val payloadHashHex: String = SignCrypto.sha256Hex(payloadBytes)

    /** Estimated chain time in ms for a given local clock timestamp. */
    fun chainTimeAt(localNowMs: Long): Long = chainNowMs + (localNowMs - readAtLocalMs)

    /** Converts a chain timestamp in ms onto the device's local clock for countdown display. */
    fun localTimeFor(chainInstantMs: Long): Long = chainInstantMs - chainNowMs + readAtLocalMs
}

/** The base fee is an estimate. The priority component is fixed by the signed wire bytes. */
data class FeePreview(
    val signatures: Int,
    val priorityLamports: BigInteger,
    val computeUnits: Long,
) {
    val estimatedLamports: BigInteger get() = priorityLamports + BigInteger.valueOf(5_000L * signatures)
}

/** Builds a contract [SignIntent] exclusively from what this device verified and decoded. */
object SignIntentFactory {
    fun intentFor(action: SignFlowAction, snapshot: VerifiedProposalSnapshot): SignIntent {
        val view = snapshot.proposal
        val vaultIndex = if (view.kind == ProposalViewKind.V_vault) view.vaultIndex else null
        return SignIntent(
            action = action.signAction,
            multisig = view.multisig,
            vaultIndex = vaultIndex,
            transactionIndex = view.index,
            payloadHash = snapshot.payloadHashHex,
        )
    }
}

/** Supplies the verified raw transaction account bytes that were shown for a proposal. */
fun interface TransactionAccountEvidenceProvider {
    fun transactionAccountBytes(multisig: Address, index: U64): ByteArray?
}

/** In-memory holder binding the currently shown verified account bytes to `(multisig, index)`. */
class VerifiedEvidenceStore : TransactionAccountEvidenceProvider {
    private val entries = ConcurrentHashMap<Pair<String, String>, ByteArray>()

    private class WalletRequest(
        val transaction: PreparedTx,
        val intent: SignIntent,
        val refresh: suspend () -> Boolean,
        val claimed: AtomicBoolean = AtomicBoolean(false),
    )
    private val releasing = AtomicReference<WalletRequest?>(null)

    /** Scope the last authorization check to exactly one reviewed transaction and wallet trip.
     * No authorization survives rejection, timeout, cancellation or an exception. */
    internal suspend fun duringWallet(
        context: PreparedSignContext,
        refresh: suspend () -> Boolean,
        open: suspend () -> SignOutcome,
    ): SignOutcome {
        val request = WalletRequest(context.preparedTx, context.intent, refresh)
        if (!releasing.compareAndSet(null, request)) return SignOutcome.Busy
        return try {
            open()
        } finally {
            releasing.compareAndSet(request, null)
        }
    }

    internal suspend fun beforeRelease(prepared: PreparedTx, intent: SignIntent): Boolean {
        val request = releasing.get() ?: return false
        return request.transaction == prepared && request.intent == intent &&
            request.claimed.compareAndSet(false, true) && request.refresh() && releasing.get() === request
    }

    fun record(multisig: Address, index: U64, transactionAccountBytes: ByteArray) {
        entries[multisig.value to index.value] = transactionAccountBytes.copyOf()
    }

    fun clear() {
        releasing.set(null)
        entries.clear()
    }

    override fun transactionAccountBytes(multisig: Address, index: U64): ByteArray? =
        entries[multisig.value to index.value]?.copyOf()
}

internal object SignCrypto {
    fun sha256Hex(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(bytes)
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }

    fun decodeCanonicalBase64(text: String): ByteArray? {
        val bytes = try {
            Base64.getDecoder().decode(text)
        } catch (_: IllegalArgumentException) {
            return null
        }
        return if (Base64.getEncoder().encodeToString(bytes) == text) bytes else null
    }

    /**
     * Extracts the canonical payload slice from raw verified VaultTransaction or ConfigTransaction
     * account bytes, matching `packages/txcheck/src/accounts.ts`.
     */
    fun extractCanonicalPayload(rawAccountBytes: ByteArray): ExtractedTransactionAccount {
        val decoded = SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, rawAccountBytes)
        return when (decoded) {
            is VaultTransactionAccount -> {
                val payload = MessageCodec.compact(decoded.message)
                ExtractedTransactionAccount(
                    kind = ProposalViewKind.V_vault,
                    multisig = decoded.multisig,
                    index = decoded.index,
                    vaultIndex = decoded.vaultIndex.toLong(),
                    payload = payload,
                )
            }
            is ConfigTransactionAccount -> {
                val payload = extractConfigActionsPayload(rawAccountBytes)
                ExtractedTransactionAccount(
                    kind = ProposalViewKind.V_config,
                    multisig = decoded.multisig,
                    index = decoded.index,
                    vaultIndex = null,
                    payload = payload,
                )
            }
            else -> throw IllegalArgumentException("Expected VaultTransaction or ConfigTransaction account")
        }
    }

    private fun extractConfigActionsPayload(raw: ByteArray): ByteArray {
        // Layout: 8 (disc) + 32 (multisig) + 32 (creator) + 8 (index) + 1 (bump) = 81 bytes,
        // followed by Borsh Vec<ConfigAction>, followed only by optional zero padding.
        val headerSize = 8 + 32 + 32 + 8 + 1
        require(raw.size >= headerSize + 4) { "Truncated ConfigTransaction account" }
        var pos = headerSize

        fun take(n: Int) {
            require(n >= 0 && n <= raw.size - pos) { "Truncated ConfigTransaction actions" }
            pos += n
        }

        fun u8(): Int {
            require(pos < raw.size) { "Truncated ConfigTransaction u8" }
            return raw[pos++].toInt() and 0xff
        }

        fun u32(): Int {
            require(raw.size - pos >= 4) { "Truncated ConfigTransaction u32" }
            val value = (raw[pos].toLong() and 0xff) or
                ((raw[pos + 1].toLong() and 0xff) shl 8) or
                ((raw[pos + 2].toLong() and 0xff) shl 16) or
                ((raw[pos + 3].toLong() and 0xff) shl 24)
            pos += 4
            require(value in 0L..raw.size.toLong()) { "ConfigTransaction vector length overflow" }
            return value.toInt()
        }

        val actionCount = u32()
        repeat(actionCount) {
            when (val tag = u8()) {
                0 -> take(33) // AddMember(pubkey 32 + permissions 1)
                1 -> take(32) // RemoveMember(pubkey 32)
                2 -> take(2) // ChangeThreshold(u16)
                3 -> take(4) // SetTimeLock(u32)
                4 -> { // AddSpendingLimit
                    take(32 + 1 + 32 + 8 + 1) // createKey, vaultIndex, mint, amount, period
                    val members = u32()
                    take(members * 32)
                    val destinations = u32()
                    take(destinations * 32)
                }
                5 -> take(32) // RemoveSpendingLimit(pubkey 32)
                6 -> { // SetRentCollector(Option<Pubkey>)
                    when (val opt = u8()) {
                        0 -> Unit
                        1 -> take(32)
                        else -> throw IllegalArgumentException("Invalid Option tag $opt in SetRentCollector")
                    }
                }
                else -> throw IllegalArgumentException("Unknown ConfigAction tag $tag")
            }
        }
        val payloadEnd = pos
        for (i in payloadEnd until raw.size) {
            require(raw[i].toInt() == 0) { "Non-zero trailing bytes after ConfigTransaction actions" }
        }
        return raw.copyOfRange(headerSize, payloadEnd)
    }
}

internal data class ExtractedTransactionAccount(
    val kind: ProposalViewKind,
    val multisig: String,
    val index: String,
    val vaultIndex: Long?,
    val payload: ByteArray,
)

/**
 * Device-local fail-closed [TransactionVerifier] for Android approver actions
 * (`approve`, `reject`, `cancel`, `execute`, `approveAndExecute`).
 *
 * Applies the PLAN section 3.3 verification rule before [com.opensquadron.app.wallet.WalletBridge]
 * opens any wallet session: canonical decode + byte-exact re-encode, packet size, fee payer and
 * single signer == connected key, empty signature slot, ComputeBudget bounds and priority fee
 * ceiling (0.005 SOL), Squads instruction allow-list and sequence, local PDA re-derivation,
 * permissionless prelude bounds, no unused accounts, and SHA-256 payload binding to the verified
 * transaction account bytes read from both endpoints.
 */
class SignTransactionVerifier(
    private val evidenceProvider: TransactionAccountEvidenceProvider,
    private val maxPriorityFeeLamports: BigInteger = DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
) : TransactionVerifier {

    override fun verify(prepared: PreparedTx, connectedKey: String, intent: SignIntent): VerifierVerdict {
        return try {
            val cleared = check(prepared, connectedKey, intent)
            VerifierVerdict.Pass(cleared)
        } catch (refused: RefusedException) {
            VerifierVerdict.Refuse(refused.code, refused.detail)
        } catch (error: Exception) {
            VerifierVerdict.Refuse("malformed", error.message ?: error.javaClass.simpleName)
        }
    }

    private fun check(prepared: PreparedTx, connectedKey: String, intent: SignIntent): ByteArray {
        try {
            Base58.address(connectedKey)
        } catch (_: Exception) {
            refuse("wrongFeePayer", "the connected key is not a valid address")
        }

        // 0. Intent shape and PreparedTx declarations.
        val expectedPurpose = when (intent.action) {
            SignAction.V_approve,
            SignAction.V_reject,
            SignAction.V_cancel,
            SignAction.V_approveAndExecute,
            -> PreparedTxPurpose.V_proposal_vote
            SignAction.V_execute -> PreparedTxPurpose.V_proposal_execute
            else -> refuse("declarationMismatch", "unsupported approver action ${intent.action}")
        }
        if (prepared.purpose != expectedPurpose) {
            refuse("declarationMismatch", "purpose ${prepared.purpose} disagrees with ${intent.action}")
        }
        if (!HASH_HEX.matches(intent.payloadHash)) {
            refuse("declarationMismatch", "intent payload hash is not 64 lowercase hex digits")
        }
        val txIndex = intent.transactionIndex
            ?: refuse("wrongTransactionIndex", "intent is missing transactionIndex")
        val numericIndex = BigInteger(txIndex.value)
        if (numericIndex < BigInteger.ONE || numericIndex > MAX_U64) {
            refuse("wrongTransactionIndex", "transactionIndex must be a positive u64")
        }
        if (prepared.multisig != intent.multisig) {
            refuse("wrongMultisig", "declared multisig ${prepared.multisig.value} differs from ${intent.multisig.value}")
        }
        if (prepared.transactionIndex != txIndex) {
            refuse("wrongTransactionIndex", "declared index ${prepared.transactionIndex?.value} differs from ${txIndex.value}")
        }

        val rawAccount = evidenceProvider.transactionAccountBytes(intent.multisig, txIndex)
            ?: refuse("declarationMismatch", "missing verified transaction account evidence for proposal ${txIndex.value}")
        val account = try {
            SignCrypto.extractCanonicalPayload(rawAccount)
        } catch (error: Exception) {
            refuse("declarationMismatch", "verified transaction account failed decoding: ${error.message}")
        }
        if (account.multisig != intent.multisig.value) {
            refuse("wrongMultisig", "transaction account belongs to ${account.multisig}")
        }
        if (account.index != txIndex.value) {
            refuse("wrongTransactionIndex", "transaction account index ${account.index} differs from ${txIndex.value}")
        }
        if (account.kind == ProposalViewKind.V_vault && account.vaultIndex != intent.vaultIndex) {
            refuse("wrongPda", "vault index ${account.vaultIndex} differs from shown ${intent.vaultIndex}")
        }
        if (account.kind == ProposalViewKind.V_config && intent.vaultIndex != null) {
            refuse("wrongPda", "config transaction was shown with vault index ${intent.vaultIndex}")
        }
        val actualHash = SignCrypto.sha256Hex(account.payload)
        if (actualHash != intent.payloadHash) {
            refuse("declarationMismatch", "payload hash $actualHash disagrees with shown ${intent.payloadHash}")
        }

        // 1. Canonical base64 decode, size check, canonical Solana wire parse + byte-exact re-encode.
        val wireBytes = SignCrypto.decodeCanonicalBase64(prepared.txB64)
            ?: refuse("malformed", "txB64 is not canonical base64")
        if (wireBytes.isEmpty() || wireBytes.size > MAX_TRANSACTION_BYTES) {
            refuse("tooLarge", "transaction is ${wireBytes.size} bytes; limit is $MAX_TRANSACTION_BYTES")
        }
        val parsed = parseCanonicalTransaction(wireBytes)
        if (!reencodeTransaction(parsed).contentEquals(wireBytes)) {
            refuse("notCanonical", "transaction wire bytes are not canonical")
        }

        // 2. Fee payer, single signer, empty signature slot.
        val feePayer = parsed.staticKeys[0]
        if (feePayer != connectedKey) {
            refuse("wrongFeePayer", "wire fee payer $feePayer is not connected key $connectedKey")
        }
        if (prepared.feePayer.value != connectedKey) {
            refuse("wrongFeePayer", "declared fee payer ${prepared.feePayer.value} is not connected key $connectedKey")
        }
        val signers = parsed.staticKeys.take(parsed.numRequiredSignatures)
        if (signers.size != 1 || signers[0] != connectedKey) {
            refuse("unexpectedSigner", "unexpected required signers: ${signers.joinToString()}")
        }
        if (prepared.requiredSigners.map { it.value } != signers) {
            refuse("declarationMismatch", "declared signers disagree with wire signers")
        }
        if (parsed.signatures.any { sig -> sig.any { it.toInt() != 0 } }) {
            refuse("unexpectedSignature", "unsigned transaction already contains a non-zero signature")
        }

        // 3. Instruction allow-list and sequence.
        val foundSquads = mutableListOf<FoundSquads>()
        val foundPrelude = mutableListOf<Pair<Int, String>>()
        val budgetIndexes = mutableListOf<Int>()
        val referencedAccounts = mutableSetOf<Int>()

        parsed.instructions.forEachIndexed { ixIndex, ix ->
            if (ix.programIdIndex >= parsed.staticKeys.size) {
                refuse("lookupTableNotAllowed", "instruction $ixIndex invokes a lookup-table program id")
            }
            referencedAccounts.add(ix.programIdIndex)
            referencedAccounts.addAll(ix.accountIndexes)
            val programId = parsed.staticKeys[ix.programIdIndex]
            when (programId) {
                ComputeBudget.PROGRAM_ID -> budgetIndexes.add(ixIndex)
                SquadsPda.PROGRAM_ID -> {
                    val name = squadsInstructionName(ix.data)
                        ?: refuse("unknownSquadsInstruction", "unknown Squads instruction at index $ixIndex")
                    foundSquads.add(FoundSquads(name, ixIndex, ix))
                }
                in ALLOWED_PRELUDE_PROGRAMS -> foundPrelude.add(ixIndex to programId)
                else -> refuse("instructionNotAllowed", "disallowed program $programId at instruction $ixIndex")
            }
        }

        val expectedSquads = expectedSquadsSequence(intent.action, account.kind)
        val foundNames = foundSquads.map { it.name }
        if (foundNames.any { it !in expectedSquads }) {
            refuse("squadsInstructionNotAllowed", "unexpected Squads instruction in ${foundNames.joinToString()}")
        }
        if (foundNames != expectedSquads) {
            refuse("squadsInstructionOrder", "expected ${expectedSquads.joinToString()}, found ${foundNames.joinToString()}")
        }
        if (prepared.squadsInstructions != foundNames) {
            refuse("declarationMismatch", "declared squadsInstructions disagree with wire instructions")
        }

        val presentPreludePrograms = foundPrelude.map { it.second }.distinct()
        if (prepared.preludePrograms.map { it.value }.toSet() != presentPreludePrograms.toSet() ||
            prepared.preludePrograms.size != presentPreludePrograms.size
        ) {
            refuse("declarationMismatch", "declared preludePrograms disagree with wire prelude")
        }

        val vaultExecute = foundSquads.firstOrNull { it.name == "vault_transaction_execute" }
        for ((preludeIdx, preludeProgram) in foundPrelude) {
            if (vaultExecute == null) {
                refuse("preludeNotAllowed", "$preludeProgram prelude without vault_transaction_execute")
            }
            if (preludeIdx > vaultExecute.index) {
                refuse("preludeNotAllowed", "$preludeProgram prelude appears after vault_transaction_execute")
            }
            val preludeIx = parsed.instructions[preludeIdx]
            if (preludeIx.accountIndexes.any { it < parsed.numRequiredSignatures }) {
                refuse("preludeTouchesSigner", "prelude instruction $preludeIdx touches a signer account")
            }
        }

        if (parsed.lookups.isNotEmpty() && vaultExecute == null) {
            refuse("lookupTableNotAllowed", "lookup tables are allowed only for vault execute")
        }

        // Check every static key and lookup entry is used (fee payer is always implicitly used).
        val totalLoaded = parsed.lookups.sumOf { it.writableIndexes.size + it.readonlyIndexes.size }
        val totalAccountSlots = parsed.staticKeys.size + totalLoaded
        for (slotIndex in 1 until totalAccountSlots) {
            if (slotIndex !in referencedAccounts) {
                refuse("wrongAccount", "unused account at index $slotIndex")
            }
        }

        // 4. Local PDA re-derivation and Squads account & arg verification.
        val multisig = intent.multisig.value
        val expectedProposalPda = SquadsPda.proposal(multisig, txIndex.value).pubkey
        val expectedTxPda = SquadsPda.transaction(multisig, txIndex.value).pubkey

        for (entry in foundSquads) {
            val ix = entry.instruction
            when (entry.name) {
                "proposal_approve", "proposal_reject" -> {
                    if (ix.accountIndexes.size != 3) {
                        refuse("wrongAccount", "${entry.name} requires 3 accounts, found ${ix.accountIndexes.size}")
                    }
                    requireStaticKey(parsed, ix.accountIndexes[0], multisig, "wrongMultisig")
                    requireStaticKey(parsed, ix.accountIndexes[1], connectedKey, "wrongMember")
                    requireSigner(parsed, ix.accountIndexes[1], "${entry.name} member")
                    requireWritable(parsed, ix.accountIndexes[1], "${entry.name} member")
                    requireStaticKey(parsed, ix.accountIndexes[2], expectedProposalPda, "wrongPda")
                    requireWritable(parsed, ix.accountIndexes[2], "${entry.name} proposal")
                    validateVoteMemoArgs(ix.data)
                }

                "proposal_cancel_v2" -> {
                    if (ix.accountIndexes.size != 4) {
                        refuse("wrongAccount", "proposal_cancel_v2 requires 4 accounts, found ${ix.accountIndexes.size}")
                    }
                    requireStaticKey(parsed, ix.accountIndexes[0], multisig, "wrongMultisig")
                    requireStaticKey(parsed, ix.accountIndexes[1], connectedKey, "wrongMember")
                    requireSigner(parsed, ix.accountIndexes[1], "proposal_cancel_v2 member")
                    requireWritable(parsed, ix.accountIndexes[1], "proposal_cancel_v2 member")
                    requireStaticKey(parsed, ix.accountIndexes[2], expectedProposalPda, "wrongPda")
                    requireWritable(parsed, ix.accountIndexes[2], "proposal_cancel_v2 proposal")
                    requireStaticKey(parsed, ix.accountIndexes[3], SquadsPda.SYSTEM_PROGRAM, "wrongAccount")
                    validateVoteMemoArgs(ix.data)
                }

                "vault_transaction_execute" -> {
                    if (ix.accountIndexes.size < 4) {
                        refuse("wrongAccount", "vault_transaction_execute requires at least 4 accounts")
                    }
                    requireStaticKey(parsed, ix.accountIndexes[0], multisig, "wrongMultisig")
                    requireStaticKey(parsed, ix.accountIndexes[1], expectedProposalPda, "wrongPda")
                    requireWritable(parsed, ix.accountIndexes[1], "vault_transaction_execute proposal")
                    requireStaticKey(parsed, ix.accountIndexes[2], expectedTxPda, "wrongPda")
                    requireStaticKey(parsed, ix.accountIndexes[3], connectedKey, "wrongMember")
                    requireSigner(parsed, ix.accountIndexes[3], "vault_transaction_execute member")
                    for (remIdx in ix.accountIndexes.drop(4)) {
                        if (remIdx < parsed.numRequiredSignatures) {
                            refuse("signerInRemainingAccounts", "remaining account index $remIdx is a signer")
                        }
                    }
                    if (ix.data.size != 8) {
                        refuse("instructionDataMalformed", "vault_transaction_execute expects no args")
                    }
                }

                "config_transaction_execute" -> {
                    if (ix.accountIndexes.size < 4) {
                        refuse("wrongAccount", "config_transaction_execute requires at least 4 accounts")
                    }
                    requireStaticKey(parsed, ix.accountIndexes[0], multisig, "wrongMultisig")
                    requireWritable(parsed, ix.accountIndexes[0], "config_transaction_execute multisig")
                    requireStaticKey(parsed, ix.accountIndexes[1], connectedKey, "wrongMember")
                    requireSigner(parsed, ix.accountIndexes[1], "config_transaction_execute member")
                    requireStaticKey(parsed, ix.accountIndexes[2], expectedProposalPda, "wrongPda")
                    requireWritable(parsed, ix.accountIndexes[2], "config_transaction_execute proposal")
                    requireStaticKey(parsed, ix.accountIndexes[3], expectedTxPda, "wrongPda")
                    if (ix.accountIndexes.size >= 5) {
                        val rentPayerKey = staticKeyOrRefuse(parsed, ix.accountIndexes[4])
                        if (rentPayerKey != SquadsPda.PROGRAM_ID) {
                            if (rentPayerKey != connectedKey) {
                                refuse("wrongMember", "config_transaction_execute rentPayer $rentPayerKey is not connected key")
                            }
                            requireSigner(parsed, ix.accountIndexes[4], "config_transaction_execute rentPayer")
                            requireWritable(parsed, ix.accountIndexes[4], "config_transaction_execute rentPayer")
                        }
                    }
                    if (ix.accountIndexes.size >= 6) {
                        val sysKey = staticKeyOrRefuse(parsed, ix.accountIndexes[5])
                        if (sysKey != SquadsPda.PROGRAM_ID && sysKey != SquadsPda.SYSTEM_PROGRAM) {
                            refuse("wrongAccount", "config_transaction_execute systemProgram is $sysKey")
                        }
                    }
                    for (remIdx in ix.accountIndexes.drop(6)) {
                        if (remIdx < parsed.numRequiredSignatures) {
                            refuse("signerInRemainingAccounts", "remaining account index $remIdx is a signer")
                        }
                    }
                    if (ix.data.size != 8) {
                        refuse("instructionDataMalformed", "config_transaction_execute expects no args")
                    }
                }
            }
        }

        // 5. ComputeBudget declarations and priority fee ceiling.
        checkComputeBudget(prepared, parsed, budgetIndexes)

        return wireBytes
    }

    /** Use the exact budget parser and ceiling used by the verifier for the displayed fee.
     * Never accept a server-supplied fee or convert an unsigned quantity through floating point. */
    internal fun feePreview(prepared: PreparedTx): FeePreview {
        val bytes = requireNotNull(SignCrypto.decodeCanonicalBase64(prepared.txB64))
        val parsed = parseCanonicalTransaction(bytes)
        val budget = parsed.instructions.indices.filter {
            parsed.staticKeys[parsed.instructions[it].programIdIndex] == ComputeBudget.PROGRAM_ID
        }
        val priority = checkComputeBudget(prepared, parsed, budget)
        return FeePreview(
            signatures = parsed.numRequiredSignatures,
            priorityLamports = priority,
            computeUnits = prepared.computeUnitLimit,
        )
    }

    private fun checkComputeBudget(
        prepared: PreparedTx,
        parsed: ParsedWireTx,
        budgetIndexes: List<Int>,
    ): BigInteger {
        val declaredLimit = prepared.computeUnitLimit
        if (declaredLimit < 0L || declaredLimit > MAX_COMPUTE_UNITS) {
            refuse("computeBudgetMismatch", "declared computeUnitLimit $declaredLimit out of range")
        }
        val declaredHeap = prepared.heapBytes ?: 0L
        if (declaredHeap != 0L && !isValidHeap(declaredHeap)) {
            refuse("computeBudgetMismatch", "declared heapBytes $declaredHeap is invalid")
        }

        val seenTags = mutableSetOf<Int>()
        var unitLimit: Long? = null
        var heapBytes: Long? = null
        var microLamportsPrice = BigInteger.ZERO

        for (ixIndex in budgetIndexes) {
            val ix = parsed.instructions[ixIndex]
            val d = ix.data
            if (ix.accountIndexes.isNotEmpty() || d.isEmpty()) {
                refuse("computeBudgetMismatch", "compute budget instruction $ixIndex has accounts or empty data")
            }
            val tag = d[0].toInt() and 0xff
            if (!seenTags.add(tag)) {
                refuse("computeBudgetMismatch", "duplicate compute budget instruction tag $tag")
            }
            when {
                tag == 1 && d.size == 5 -> {
                    val value = readU32Le(d, 1)
                    if (!isValidHeap(value)) refuse("computeBudgetMismatch", "invalid heap frame $value")
                    heapBytes = value
                }
                tag == 2 && d.size == 5 -> {
                    val value = readU32Le(d, 1)
                    if (value == 0L || value > MAX_COMPUTE_UNITS) {
                        refuse("computeBudgetMismatch", "invalid compute unit limit $value")
                    }
                    unitLimit = value
                }
                tag == 3 && d.size == 9 -> {
                    microLamportsPrice = readU64Le(d, 1)
                }
                tag == 4 && d.size == 5 -> {
                    val value = readU32Le(d, 1)
                    if (value == 0L) refuse("computeBudgetMismatch", "loaded accounts data size limit cannot be 0")
                }
                else -> refuse("computeBudgetMismatch", "unknown compute budget instruction tag $tag (${d.size} bytes)")
            }
        }

        if (declaredLimit > 0L) {
            if (unitLimit != declaredLimit) {
                refuse("computeBudgetMismatch", "wire unit limit $unitLimit differs from declared $declaredLimit")
            }
        } else if (unitLimit != null) {
            refuse("computeBudgetMismatch", "wire contains unexpected unit limit $unitLimit")
        }

        if (declaredHeap > 0L) {
            if (heapBytes != declaredHeap) {
                refuse("computeBudgetMismatch", "wire heap $heapBytes differs from declared $declaredHeap")
            }
        } else if (heapBytes != null) {
            refuse("computeBudgetMismatch", "wire contains unexpected heap frame $heapBytes")
        }

        val nonBudgetCount = parsed.instructions.size - budgetIndexes.size
        val effectiveUnits = unitLimit
            ?: minOf(MAX_COMPUTE_UNITS, 200_000L * nonBudgetCount + 3_000L * budgetIndexes.size)
        val priorityFeeLamports = (microLamportsPrice.multiply(BigInteger.valueOf(effectiveUnits))
            .add(BigInteger.valueOf(999_999L)))
            .divide(BigInteger.valueOf(1_000_000L))
        if (priorityFeeLamports > maxPriorityFeeLamports) {
            refuse("priorityFeeTooHigh", "priority fee $priorityFeeLamports exceeds ceiling $maxPriorityFeeLamports")
        }
        return priorityFeeLamports
    }

    private fun expectedSquadsSequence(action: SignAction, kind: ProposalViewKind): List<String> {
        val executeName = if (kind == ProposalViewKind.V_config) {
            "config_transaction_execute"
        } else {
            "vault_transaction_execute"
        }
        return when (action) {
            SignAction.V_approve -> listOf("proposal_approve")
            SignAction.V_reject -> listOf("proposal_reject")
            SignAction.V_cancel -> listOf("proposal_cancel_v2")
            SignAction.V_execute -> listOf(executeName)
            SignAction.V_approveAndExecute -> listOf("proposal_approve", executeName)
            else -> refuse("declarationMismatch", "unsupported action $action")
        }
    }

    private fun validateVoteMemoArgs(data: ByteArray) {
        if (data.size < 9) refuse("instructionDataMalformed", "vote instruction args truncated")
        when (val tag = data[8].toInt() and 0xff) {
            0 -> if (data.size != 9) refuse("instructionDataMalformed", "trailing bytes after empty memo")
            1 -> {
                if (data.size < 13) refuse("instructionDataMalformed", "truncated memo length")
                val len = readU32Le(data, 9)
                if (len > MAX_TRANSACTION_BYTES.toLong() || 13 + len.toInt() != data.size) {
                    refuse("instructionDataMalformed", "memo length $len disagrees with instruction data size ${data.size}")
                }
            }
            else -> refuse("instructionDataMalformed", "invalid Option tag $tag in vote memo")
        }
    }

    private fun staticKeyOrRefuse(parsed: ParsedWireTx, index: Int): String {
        if (index >= parsed.staticKeys.size) {
            refuse("lookupTableNotAllowed", "fixed Squads account at index $index is loaded from a lookup table")
        }
        return parsed.staticKeys[index]
    }

    private fun requireStaticKey(parsed: ParsedWireTx, index: Int, expected: String, code: String) {
        val actual = staticKeyOrRefuse(parsed, index)
        if (actual != expected) refuse(code, "account $actual differs from expected $expected")
    }

    private fun requireSigner(parsed: ParsedWireTx, index: Int, label: String) {
        if (index >= parsed.numRequiredSignatures) refuse("wrongAccount", "$label must be a signer")
    }

    private fun requireWritable(parsed: ParsedWireTx, index: Int, label: String) {
        val writable = when {
            index < parsed.numRequiredSignatures ->
                index < parsed.numRequiredSignatures - parsed.numReadonlySigned
            index < parsed.staticKeys.size ->
                index - parsed.numRequiredSignatures <
                    (parsed.staticKeys.size - parsed.numRequiredSignatures - parsed.numReadonlyUnsigned)
            else -> false
        }
        if (!writable) refuse("wrongAccount", "$label must be writable")
    }

    private fun parseCanonicalTransaction(bytes: ByteArray): ParsedWireTx {
        var pos = 0

        fun readByte(): Int {
            if (pos >= bytes.size) refuse("malformed", "unexpected end of transaction")
            return bytes[pos++].toInt() and 0xff
        }

        fun readBytes(count: Int): ByteArray {
            if (count < 0 || count > bytes.size - pos) refuse("malformed", "truncated transaction slice")
            return bytes.copyOfRange(pos, pos + count).also { pos += count }
        }

        fun readShortVec(): Int {
            var value = 0
            var shift = 0
            var byteCount = 0
            while (true) {
                if (byteCount >= 3) refuse("malformed", "compact-u16 exceeds 3 bytes")
                val b = readByte()
                byteCount++
                value = value or ((b and 0x7f) shl shift)
                if ((b and 0x80) == 0) {
                    if (byteCount > 1 && b == 0) refuse("notCanonical", "non-minimal compact-u16")
                    break
                }
                shift += 7
            }
            if (value > 0xffff) refuse("malformed", "compact-u16 overflow")
            return value
        }

        val sigCount = readShortVec()
        if (sigCount < 1) refuse("malformed", "transaction must have at least one signature slot")
        val signatures = List(sigCount) { readBytes(64) }

        val first = readByte()
        val isV0: Boolean
        val numRequiredSignatures: Int
        if ((first and 0x80) != 0) {
            val version = first and 0x7f
            if (version != 0) refuse("unsupportedVersion", "unsupported transaction version $version")
            isV0 = true
            numRequiredSignatures = readByte()
        } else {
            isV0 = false
            numRequiredSignatures = first
        }
        if (numRequiredSignatures != sigCount) {
            refuse("malformed", "header numRequiredSignatures $numRequiredSignatures != sigCount $sigCount")
        }
        val numReadonlySigned = readByte()
        val numReadonlyUnsigned = readByte()

        val keyCount = readShortVec()
        if (keyCount < numRequiredSignatures || numReadonlySigned > numRequiredSignatures ||
            numReadonlyUnsigned > keyCount - numRequiredSignatures
        ) {
            refuse("malformed", "invalid message header counts")
        }
        val staticKeys = List(keyCount) { Base58.encode(readBytes(32)) }
        if (staticKeys.distinct().size != staticKeys.size) {
            refuse("malformed", "duplicate static account keys")
        }
        val blockhash = readBytes(32)

        val ixCount = readShortVec()
        if (ixCount < 1) refuse("malformed", "transaction has no instructions")
        val instructions = List(ixCount) {
            val programIdIndex = readByte()
            val accountCount = readShortVec()
            val accountIndexes = List(accountCount) { readByte() }
            val dataLen = readShortVec()
            val data = readBytes(dataLen)
            ParsedCompiledIx(programIdIndex, accountIndexes, data)
        }

        val lookups = if (isV0) {
            val lookupCount = readShortVec()
            List(lookupCount) {
                val tableKey = Base58.encode(readBytes(32))
                val writableCount = readShortVec()
                val writableIndexes = List(writableCount) { readByte() }
                val readonlyCount = readShortVec()
                val readonlyIndexes = List(readonlyCount) { readByte() }
                if (writableIndexes.isEmpty() && readonlyIndexes.isEmpty()) {
                    refuse("malformed", "empty address table lookup for $tableKey")
                }
                ParsedLookup(tableKey, writableIndexes, readonlyIndexes)
            }
        } else {
            emptyList()
        }

        if (pos != bytes.size) {
            refuse("trailingBytes", "${bytes.size - pos} trailing bytes after message")
        }

        val totalAccounts = staticKeys.size + lookups.sumOf { it.writableIndexes.size + it.readonlyIndexes.size }
        if (totalAccounts > 256) refuse("malformed", "transaction references more than 256 accounts")
        for (ix in instructions) {
            if (ix.programIdIndex >= totalAccounts || ix.accountIndexes.any { it >= totalAccounts }) {
                refuse("malformed", "instruction account index out of range")
            }
        }

        return ParsedWireTx(
            isV0 = isV0,
            signatures = signatures,
            numRequiredSignatures = numRequiredSignatures,
            numReadonlySigned = numReadonlySigned,
            numReadonlyUnsigned = numReadonlyUnsigned,
            staticKeys = staticKeys,
            blockhash = blockhash,
            instructions = instructions,
            lookups = lookups,
        )
    }

    private fun reencodeTransaction(tx: ParsedWireTx): ByteArray {
        val out = ByteArrayOutputStream()
        fun writeShortVec(value: Int) {
            var remaining = value
            while (true) {
                var byte = remaining and 0x7f
                remaining = remaining ushr 7
                if (remaining != 0) byte = byte or 0x80
                out.write(byte)
                if (remaining == 0) break
            }
        }
        writeShortVec(tx.signatures.size)
        tx.signatures.forEach { out.write(it) }
        if (tx.isV0) out.write(0x80)
        out.write(tx.numRequiredSignatures)
        out.write(tx.numReadonlySigned)
        out.write(tx.numReadonlyUnsigned)
        writeShortVec(tx.staticKeys.size)
        tx.staticKeys.forEach { out.write(Base58.address(it)) }
        out.write(tx.blockhash)
        writeShortVec(tx.instructions.size)
        for (ix in tx.instructions) {
            out.write(ix.programIdIndex)
            writeShortVec(ix.accountIndexes.size)
            ix.accountIndexes.forEach { out.write(it) }
            writeShortVec(ix.data.size)
            out.write(ix.data)
        }
        if (tx.isV0) {
            writeShortVec(tx.lookups.size)
            for (lookup in tx.lookups) {
                out.write(Base58.address(lookup.tableKey))
                writeShortVec(lookup.writableIndexes.size)
                lookup.writableIndexes.forEach { out.write(it) }
                writeShortVec(lookup.readonlyIndexes.size)
                lookup.readonlyIndexes.forEach { out.write(it) }
            }
        }
        return out.toByteArray()
    }

    private fun isValidHeap(bytes: Long): Boolean =
        bytes in MIN_HEAP_BYTES..MAX_HEAP_BYTES && bytes % 1024L == 0L

    private fun readU32Le(bytes: ByteArray, offset: Int): Long =
        (bytes[offset].toLong() and 0xff) or
            ((bytes[offset + 1].toLong() and 0xff) shl 8) or
            ((bytes[offset + 2].toLong() and 0xff) shl 16) or
            ((bytes[offset + 3].toLong() and 0xff) shl 24)

    private fun readU64Le(bytes: ByteArray, offset: Int): BigInteger =
        BigInteger(1, bytes.copyOfRange(offset, offset + 8).reversedArray())

    private fun squadsInstructionName(data: ByteArray): String? {
        if (data.size < 8) return null
        val hex = data.copyOfRange(0, 8).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return SQUADS_DISCRIMINATORS[hex]
    }

    private fun refuse(code: String, detail: String): Nothing = throw RefusedException(code, detail)

    private class RefusedException(val code: String, val detail: String) : RuntimeException(detail)
    private class FoundSquads(val name: String, val index: Int, val instruction: ParsedCompiledIx)
    private class ParsedCompiledIx(val programIdIndex: Int, val accountIndexes: List<Int>, val data: ByteArray)
    private class ParsedLookup(val tableKey: String, val writableIndexes: List<Int>, val readonlyIndexes: List<Int>)
    private class ParsedWireTx(
        val isV0: Boolean,
        val signatures: List<ByteArray>,
        val numRequiredSignatures: Int,
        val numReadonlySigned: Int,
        val numReadonlyUnsigned: Int,
        val staticKeys: List<String>,
        val blockhash: ByteArray,
        val instructions: List<ParsedCompiledIx>,
        val lookups: List<ParsedLookup>,
    )

    companion object {
        val DEFAULT_MAX_PRIORITY_FEE_LAMPORTS: BigInteger = BigInteger.valueOf(5_000_000L)
        private const val MAX_COMPUTE_UNITS = 1_400_000L
        private const val MIN_HEAP_BYTES = 32_768L
        private const val MAX_HEAP_BYTES = 262_144L
        private val MAX_U64 = BigInteger("18446744073709551615")
        private val HASH_HEX = Regex("^[0-9a-f]{64}$")

        /** Fixed permissionless prelude program allow-list (Percolator core). */
        val ALLOWED_PRELUDE_PROGRAMS: Set<String> = setOf(PercolatorDecoder.PROGRAM)

        private val SQUADS_DISCRIMINATORS: Map<String, String> = mapOf(
            "9025a488bcd82af8" to "proposal_approve",
            "f33e869ce66af687" to "proposal_reject",
            "cd29c23ddc8b10f7" to "proposal_cancel_v2",
            "c208a15799a419ab" to "vault_transaction_execute",
            "7292f4bdfc8c2428" to "config_transaction_execute",
        )
    }
}
