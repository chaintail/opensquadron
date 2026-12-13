package com.opensquadron.app.feature.sign

import android.content.Context
import android.content.SharedPreferences
import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore
import com.opensquadron.app.feature.links.PreferencesLinkStore
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58

/** Thrown when a durable [PendingSubmissionStore] cannot flush sending state to disk before signing or broadcast. */
class PendingSubmissionPersistenceException(message: String) : IllegalStateException(message)

/**
 * Durable record of a verified signed transaction that has left the wallet and has not yet been
 * decided as landed, failed on-chain, or expired by block height across both independent RPC
 * endpoints. Scoped by `(multisig, index, action, signer)`.
 */
data class PendingSubmission(
    val multisig: Address,
    val index: U64,
    val action: SignFlowAction,
    val signer: Address,
    val signature: Sig,
    val lastValidBlockHeight: Long,
    val recordedAtMs: Long,
) {
    init {
        require(lastValidBlockHeight in 0L..MAX_SAFE_BLOCK_HEIGHT) {
            "lastValidBlockHeight must be in 0..$MAX_SAFE_BLOCK_HEIGHT"
        }
        require(recordedAtMs >= 0L) { "recordedAtMs must be nonnegative" }
    }

    companion object {
        internal const val MAX_SAFE_BLOCK_HEIGHT: Long = 9_007_199_254_740_991L
    }
}

/**
 * Result of checking [PendingSubmissionStore] for an unsettled submission conflicting with
 * `(multisig, index, action, signer)`.
 */
sealed interface PendingConflict {
    /** A complete, valid persisted submission is in flight and must be reconciled. */
    data class Valid(val submission: PendingSubmission) : PendingConflict

    /** The wallet might have sent a defensive vote before its callback reached the app. */
    data class AwaitingReceipt(val dispatch: WalletDispatch) : PendingConflict

    /**
     * A stored pending record (or the persisted blob as a whole) is unreadable or missing a
     * required field and could cover this action. Never dropped silently: blocks the action until
     * both independent RPC endpoints settle [signature] (if recovered).
     */
    data class Unreadable(
        val reason: String,
        val signature: Sig? = null,
        val pendingSigner: Address? = null,
        val pendingAction: SignFlowAction? = null,
        val rawEntry: String? = null,
        val wholeStoreCorrupt: Boolean = false,
    ) : PendingConflict
}

/**
 * Persists in-flight verified signed transactions across process death so Back, a timeout, or a
 * restart can never start a second wallet session for the same action until both RPC endpoints
 * decide whether the first transaction landed or expired.
 *
 * Every entry is keyed by `(multisig, index, action, signer)` so a wallet switch or another
 * squadron cannot attribute one member's pending approval to another or block independent voters.
 * Unreadable or incomplete entries are preserved verbatim on unrelated writes and fail closed via
 * [findConflict] rather than being dropped silently.
 */
interface PendingSubmissionStore {
    fun load(multisig: Address, index: U64, action: SignFlowAction, signer: Address): PendingSubmission?
    fun loadForProposal(multisig: Address, index: U64, signer: Address): List<PendingSubmission>
    fun loadPendingExecutions(multisig: Address, index: U64): List<PendingSubmission>
    fun save(submission: PendingSubmission)
    fun clear(multisig: Address, index: U64, action: SignFlowAction, signer: Address)

    /**
     * Verifies before the wallet opens that durable storage is readable (not whole-blob corrupt)
     * and can flush synchronously. Throws [PendingSubmissionPersistenceException] on failure so
     * the signing action aborts before any wallet session starts.
     */
    fun verifyWritable()

    /** Must fail closed for stores which cannot durably reserve a wallet-side send. */
    fun reserve(dispatch: WalletDispatch) {
        throw PendingSubmissionPersistenceException("No wallet handoff journal.")
    }

    /** A delayed callback must never replace a newer handoff or a receipt. */
    fun finishDispatch(dispatch: WalletDispatch, receipt: PendingSubmission): Boolean {
        if (dispatch.key() != receipt.key() || dispatch.lastValidBlockHeight != receipt.lastValidBlockHeight ||
            findConflict(dispatch.multisig, dispatch.index, dispatch.action, dispatch.signer) !=
            PendingConflict.AwaitingReceipt(dispatch)) return false
        save(receipt)
        return true
    }

    fun clearIfCurrent(receipt: PendingSubmission) {
        with(receipt) {
            if (load(multisig, index, action, signer) == receipt) clear(multisig, index, action, signer)
        }
    }

    /** Clear the exact previous attempt only. A later attempt or receipt must survive. */
    fun clearDispatch(dispatch: WalletDispatch): Boolean = false

    fun notices(multisig: Address, signer: Address, otherExecutions: Boolean = false): List<SubmissionNotice> = emptyList()
    fun isMemoryOnly(submission: PendingSubmission): Boolean = false

    /**
     * Returns any valid or unreadable pending submission conflicting with
     * `(multisig, index, action, signer)`. Fails closed on missing fields or corrupt data.
     */
    fun findConflict(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ): PendingConflict? = findConflicting(multisig, index, action, signer)?.let(PendingConflict::Valid)

    /**
     * Removes one exact verbatim unreadable JSON entry once both independent RPC endpoints have
     * settled its signature, preserving all other valid and unreadable entries verbatim.
     */
    fun clearUnreadableEntry(rawEntry: String) {}

    /**
     * Retains a broadcast submission in process memory when disk persistence unexpectedly fails
     * after the wallet already broadcast (`SignAndSend`), blocking any second wallet session in
     * this process until both endpoints settle the signature.
     */
    fun retainInMemoryFallback(submission: PendingSubmission) {}

    companion object {
        fun inMemory(): PendingSubmissionStore = KeyValuePendingSubmissionStore(InMemoryLinkStore())

        /**
         * Wraps a **synchronous** [LinkKeyValueStore] (such as [InMemoryLinkStore] in tests or a
         * synchronous disk adapter). Refuses [PreferencesLinkStore] because it flushes via async
         * `apply()`; production callers must use [preferences] for synchronous `commit()` durability.
         */
        fun fromKeyValue(store: LinkKeyValueStore): PendingSubmissionStore =
            KeyValuePendingSubmissionStore(store)

        fun preferences(
            context: Context,
            fileName: String = PreferencesPendingSubmissionStore.DEFAULT_FILE,
        ): PendingSubmissionStore = PreferencesPendingSubmissionStore(context, fileName)
    }
}

/**
 * Returns any unsettled valid [PendingSubmission] that must be reconciled across both endpoints
 * before starting a new wallet session for `(multisig, index, action, signer)`.
 *
 * Callers enforcing the signing gate must use [PendingSubmissionStore.findConflict] so unreadable
 * or incomplete stored entries also fail closed.
 */
internal fun PendingSubmissionStore.findConflicting(
    multisig: Address,
    index: U64,
    action: SignFlowAction,
    signer: Address,
): PendingSubmission? {
    load(multisig, index, action, signer)?.let { return it }
    val ownRelated = relatedOwnActions(action)
    ownRelated.firstNotNullOfOrNull { load(multisig, index, it, signer) }?.let { return it }
    if (action.executesProposal) {
        loadPendingExecutions(multisig, index).firstOrNull()?.let { return it }
    }
    return null
}

private fun relatedOwnActions(action: SignFlowAction): List<SignFlowAction> = when (action) {
    SignFlowAction.Approve -> listOf(SignFlowAction.ApproveAndExecute)
    SignFlowAction.Execute -> listOf(SignFlowAction.ApproveAndExecute)
    SignFlowAction.ApproveAndExecute -> listOf(SignFlowAction.Approve, SignFlowAction.Execute)
    SignFlowAction.Reject, SignFlowAction.Cancel -> emptyList()
}

private fun actionsConflictForSameSigner(
    existingAction: SignFlowAction,
    queryAction: SignFlowAction,
): Boolean = existingAction == queryAction || existingAction in relatedOwnActions(queryAction)

private data class PendingKey(
    val multisig: Address,
    val index: U64,
    val action: SignFlowAction,
    val signer: Address,
)

private fun PendingSubmission.key(): PendingKey = PendingKey(multisig, index, action, signer)
private fun WalletDispatch.key(): PendingKey = PendingKey(multisig, index, action, signer)

private fun DecodedStore.Parsed.preserved(except: PendingKey? = null): List<JsonElement> =
    unreadable.map { it.raw } + dispatches.filterNot { it.key() == except }.map { it.encode() }

private fun mergeValidEntries(
    diskValid: List<PendingSubmission>,
    fallback: Map<PendingKey, PendingSubmission>,
): List<PendingSubmission> {
    if (fallback.isEmpty()) return diskValid
    val byKey = linkedMapOf<PendingKey, PendingSubmission>()
    for ((k, v) in fallback) {
        byKey[k] = v
    }
    for (entry in diskValid) {
        byKey[entry.key()] = entry
    }
    return byKey.values.toList()
}

private fun resolvePendingConflict(
    decoded: DecodedStore,
    fallback: Map<PendingKey, PendingSubmission>,
    multisig: Address,
    index: U64,
    action: SignFlowAction,
    signer: Address,
): PendingConflict? {
    if (decoded is DecodedStore.WholeBlobCorrupt) {
        return PendingConflict.Unreadable(
            reason = "Stored pending submission data on this device could not be read.",
            wholeStoreCorrupt = true,
        )
    }
    val parsed = decoded as DecodedStore.Parsed
    val merged = mergeValidEntries(parsed.valid, fallback)

    // 1. Exact or related own valid pending submission.
    merged.firstOrNull {
        it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
    }?.let { return PendingConflict.Valid(it) }
    val ownRelated = relatedOwnActions(action)
    ownRelated.firstNotNullOfOrNull { rel ->
        merged.firstOrNull {
            it.multisig == multisig && it.index == index && it.action == rel && it.signer == signer
        }
    }?.let { return PendingConflict.Valid(it) }

    parsed.dispatches.firstOrNull {
        it.multisig == multisig && it.index == index && it.signer == signer
    }?.let { return PendingConflict.AwaitingReceipt(it) }

    // 2. Unreadable entry matching this signer's action (or lacking multisig/index scope).
    parsed.unreadable.firstOrNull {
        it.conflictsWithOwnOrUnknown(multisig, index, action, signer)
    }?.let { return it.toConflict() }

    // 3. Cross-member valid or unreadable execution on the same proposal.
    if (action.executesProposal) {
        merged.firstOrNull {
            it.multisig == multisig && it.index == index && it.action.executesProposal
        }?.let { return PendingConflict.Valid(it) }
        parsed.unreadable.firstOrNull {
            it.conflictsWithCrossMemberExecution(multisig, index)
        }?.let { return it.toConflict() }
    }
    return null
}

/**
 * [PendingSubmissionStore] backed by a synchronous [LinkKeyValueStore] (for tests or synchronous
 * storage adapters). Refuses [PreferencesLinkStore], which writes asynchronously via `apply()`;
 * use [PreferencesPendingSubmissionStore] for durable Android persistence.
 */
class KeyValuePendingSubmissionStore(
    private val store: LinkKeyValueStore,
) : PendingSubmissionStore {

    private val inMemoryFallback = linkedMapOf<PendingKey, PendingSubmission>()
    private val writeCheckSeq = AtomicLong(0L)

    init {
        require(store !is PreferencesLinkStore) {
            "PreferencesLinkStore writes asynchronously with apply(); use PendingSubmissionStore.preferences(context) for synchronous commit() durability."
        }
    }

    @Synchronized
    override fun load(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ): PendingSubmission? = validEntries().firstOrNull {
        it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
    }

    @Synchronized
    override fun loadForProposal(
        multisig: Address,
        index: U64,
        signer: Address,
    ): List<PendingSubmission> = validEntries().filter {
        it.multisig == multisig && it.index == index && it.signer == signer
    }

    @Synchronized
    override fun loadPendingExecutions(
        multisig: Address,
        index: U64,
    ): List<PendingSubmission> = validEntries().filter {
        it.multisig == multisig && it.index == index && it.action.executesProposal
    }

    @Synchronized
    override fun findConflict(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ): PendingConflict? = resolvePendingConflict(
        decoded = readRawState(),
        fallback = inMemoryFallback,
        multisig = multisig,
        index = index,
        action = action,
        signer = signer,
    )

    @Synchronized
    override fun verifyWritable() {
        if (readRawState() is DecodedStore.WholeBlobCorrupt) {
            throw PendingSubmissionPersistenceException(
                "Stored pending submission data on this device could not be read.",
            )
        }
        try {
            val previous = store.getString(WRITE_CHECK_KEY)
            var next = writeCheckSeq.incrementAndGet().toString()
            if (next == previous) next = writeCheckSeq.incrementAndGet().toString()
            store.putString(WRITE_CHECK_KEY, next)
            check(store.getString(WRITE_CHECK_KEY) == next)
        } catch (error: Exception) {
            throw PendingSubmissionPersistenceException(
                error.message ?: "Could not verify pending submission storage before opening wallet.",
            )
        }
    }

    @Synchronized
    override fun reserve(dispatch: WalletDispatch) {
        val parsed = readRawState() as? DecodedStore.Parsed
            ?: throw PendingSubmissionPersistenceException("Cannot read the submission journal.")
        if (SignFlowAction.entries.any { action ->
                resolvePendingConflict(parsed, inMemoryFallback, dispatch.multisig, dispatch.index, action, dispatch.signer) != null
            }) throw PendingSubmissionPersistenceException("A submission already needs review.")
        try {
            writeAll(parsed.valid, parsed.preserved() + dispatch.encode())
        } catch (failure: Exception) {
            // A failed SharedPreferences commit may have changed its process cache.
            // The wallet cannot receive the bytes on this branch.
            runCatching { clearDispatch(dispatch) }
            throw failure
        }
    }

    @Synchronized
    override fun finishDispatch(dispatch: WalletDispatch, receipt: PendingSubmission): Boolean =
        super.finishDispatch(dispatch, receipt)

    @Synchronized
    override fun clearIfCurrent(receipt: PendingSubmission) = super.clearIfCurrent(receipt)

    @Synchronized
    override fun clearDispatch(dispatch: WalletDispatch): Boolean {
        val parsed = readRawState() as? DecodedStore.Parsed ?: return false
        val key = dispatch.key()
        if (parsed.dispatches.singleOrNull { it.key() == key } != dispatch ||
            key in inMemoryFallback || parsed.valid.any { it.key() == key }) return false
        writeAll(parsed.valid, parsed.preserved(except = key))
        return true
    }

    @Synchronized
    override fun isMemoryOnly(submission: PendingSubmission): Boolean =
        inMemoryFallback[submission.key()] == submission

    @Synchronized
    override fun notices(multisig: Address, signer: Address, otherExecutions: Boolean): List<SubmissionNotice> {
        val parsed = readRawState() as? DecodedStore.Parsed
        val entries = mergeValidEntries(parsed?.valid.orEmpty(), inMemoryFallback)
        val own = entries.filter { it.multisig == multisig && it.signer == signer }.map {
            val state = if (isMemoryOnly(it)) SubmissionNotice.State.MemoryOnly else SubmissionNotice.State.Receipt
            it.recordedAtMs to SubmissionNotice(it.index, it.action, state)
        }
        val markers = parsed?.dispatches.orEmpty().filter { it.multisig == multisig && it.signer == signer }.map {
            it.recordedAtMs to SubmissionNotice(it.index, it.action, SubmissionNotice.State.NoReceipt)
        }
        val other = if (otherExecutions) entries.filter {
            it.multisig == multisig && it.signer != signer && it.action.executesProposal
        }.map { SubmissionNotice(it.index, SignFlowAction.Execute, SubmissionNotice.State.OtherExecution) } else emptyList()
        val damaged = parsed?.unreadable.orEmpty().mapNotNull {
            val network = (it.raw as? JsonObject)?.get("network")
            if ((network == null || network == JsonPrimitive(com.opensquadron.app.wallet.SOLANA_MAINNET)) &&
                it.multisig == multisig && it.signer == signer && it.index != null && it.action != null) {
                SubmissionNotice(it.index, it.action, SubmissionNotice.State.Unreadable)
            } else null
        }
        // The callback can arrive after a clock adjustment. Always prefer a receipt to its marker.
        val waiting = markers.filterNot { marker -> own.any { it.second.index == marker.second.index } }
        return ((own + waiting).sortedByDescending { it.first }.map { it.second } + damaged + other)
            .distinctBy { it.index }
    }

    @Synchronized
    override fun save(submission: PendingSubmission) {
        val parsed = when (val state = readRawState()) {
            is DecodedStore.Parsed -> state
            is DecodedStore.WholeBlobCorrupt -> throw PendingSubmissionPersistenceException(
                "Stored pending submission data on this device could not be read.",
            )
        }
        val updated = parsed.valid
            .filterNot { it.key() == submission.key() } + submission
        writeAll(updated, parsed.preserved(except = submission.key()))
        inMemoryFallback.remove(submission.key())
    }

    @Synchronized
    override fun clear(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ) {
        val target = PendingKey(multisig, index, action, signer)
        when (val state = readRawState()) {
            is DecodedStore.WholeBlobCorrupt -> {
                // Never overwrite or erase a corrupt disk blob; only drop any in-memory fallback.
                inMemoryFallback.remove(target)
            }
            is DecodedStore.Parsed -> {
                val hadOnDisk = state.valid.any { it.key() == target } ||
                    (target in inMemoryFallback && state.dispatches.any { it.key() == target })
                if (hadOnDisk) {
                    val remaining = state.valid.filterNot { it.key() == target }
                    writeAll(remaining, state.preserved(except = target))
                }
                inMemoryFallback.remove(target)
            }
        }
    }

    @Synchronized
    override fun clearUnreadableEntry(rawEntry: String) {
        val parsed = readRawState() as? DecodedStore.Parsed ?: return
        val idx = parsed.unreadable.indexOfFirst { it.rawCanonical == rawEntry }
        if (idx < 0) return
        val remainingUnreadable = parsed.unreadable.filterIndexed { i, _ -> i != idx }.map { it.raw }
        writeAll(parsed.valid, remainingUnreadable + parsed.dispatches.map { it.encode() })
    }

    @Synchronized
    override fun retainInMemoryFallback(submission: PendingSubmission) {
        inMemoryFallback[submission.key()] = submission
    }

    private fun validEntries(): List<PendingSubmission> {
        val disk = (readRawState() as? DecodedStore.Parsed)?.valid ?: emptyList()
        return mergeValidEntries(disk, inMemoryFallback)
    }

    private fun readRawState(): DecodedStore {
        val raw = store.getString(STORAGE_KEY) ?: return DecodedStore.Parsed(emptyList(), emptyList())
        return PendingSubmissionCodec.decodeAll(raw)
    }

    private fun writeAll(entries: List<PendingSubmission>, preservedRaw: List<JsonElement>) {
        try {
            if (entries.isEmpty() && preservedRaw.isEmpty()) {
                store.remove(STORAGE_KEY)
                check(store.getString(STORAGE_KEY) == null)
            } else {
                val encoded = PendingSubmissionCodec.encode(entries, preservedRaw)
                store.putString(STORAGE_KEY, encoded)
                check(store.getString(STORAGE_KEY) == encoded)
            }
        } catch (error: Exception) {
            if (error is PendingSubmissionPersistenceException) throw error
            throw PendingSubmissionPersistenceException(
                error.message ?: "Could not persist pending submission state.",
            )
        }
    }

    companion object {
        const val STORAGE_KEY: String = "sign.pendingSubmissions.v1"
        internal const val WRITE_CHECK_KEY: String = "sign.pendingSubmissions.writeCheck.v1"
    }
}

/**
 * Device-local private [SharedPreferences] store for [PendingSubmission] records. Uses synchronous
 * `commit()` and verifies its return value so a failed disk flush throws
 * [PendingSubmissionPersistenceException] and aborts before wallet signing or broadcast starts.
 * App backup is disabled in the manifest; records hold only public signatures and proposal
 * identifiers, never keys or authorization tokens.
 */
class PreferencesPendingSubmissionStore internal constructor(
    prefs: SharedPreferences,
) : PendingSubmissionStore by processStore(prefs) {
    constructor(
        context: Context,
        fileName: String = DEFAULT_FILE,
    ) : this(context.applicationContext.getSharedPreferences(fileName, Context.MODE_PRIVATE))

    companion object {
        const val DEFAULT_FILE: String = "com.opensquadron.app.sign"
    }
}

// Shared across ordinary activity recreation and route changes. The app-private preference file
// owns one synchronized store and its volatile receipts for this process, never an Activity.
private val sessions = java.util.IdentityHashMap<SharedPreferences, KeyValuePendingSubmissionStore>()

private fun processStore(prefs: SharedPreferences) = synchronized(sessions) {
    sessions.getOrPut(prefs) { KeyValuePendingSubmissionStore(CommittedPreferences(prefs)) }
}

private class CommittedPreferences(private val prefs: SharedPreferences) : LinkKeyValueStore {
    override fun getString(key: String): String? = try {
        if (key == KeyValuePendingSubmissionStore.WRITE_CHECK_KEY) prefs.getLong(key, 0L).toString()
        else prefs.getString(key, null)
    } catch (_: ClassCastException) {
        "" // A value of the wrong type is corrupt, never an empty journal.
    }

    override fun putString(key: String, value: String) {
        val editor = prefs.edit()
        if (key == KeyValuePendingSubmissionStore.WRITE_CHECK_KEY) editor.putLong(key, value.toLong())
        else editor.putString(key, value)
        commit(editor)
    }

    override fun remove(key: String) = commit(prefs.edit().remove(key))

    private fun commit(editor: SharedPreferences.Editor) {
        if (!editor.commit()) throw PendingSubmissionPersistenceException("Could not save submission state.")
    }
}

internal sealed interface DecodedStore {
    data class Parsed(
        val valid: List<PendingSubmission>,
        val unreadable: List<UnreadableEntry>,
        val dispatches: List<WalletDispatch> = emptyList(),
    ) : DecodedStore

    data class WholeBlobCorrupt(val raw: String) : DecodedStore
}

internal data class UnreadableEntry(
    val raw: JsonElement,
    val reason: String,
    val multisig: Address?,
    val index: U64?,
    val action: SignFlowAction?,
    val signer: Address?,
    val signature: Sig?,
) {
    val rawCanonical: String
        get() = raw.toString()

    fun conflictsWithOwnOrUnknown(
        queryMultisig: Address,
        queryIndex: U64,
        queryAction: SignFlowAction,
        querySigner: Address,
    ): Boolean {
        if (multisig == null || index == null) return true
        if (multisig != queryMultisig || index != queryIndex) return false
        if (signer != null && signer != querySigner) return false
        if (action == null) return true
        return actionsConflictForSameSigner(existingAction = action, queryAction = queryAction)
    }

    fun conflictsWithCrossMemberExecution(
        queryMultisig: Address,
        queryIndex: U64,
    ): Boolean {
        if (multisig == null || index == null) return true
        if (multisig != queryMultisig || index != queryIndex) return false
        return action == null || action.executesProposal
    }

    fun toConflict(): PendingConflict.Unreadable = PendingConflict.Unreadable(
        reason = reason,
        signature = signature,
        pendingSigner = signer,
        pendingAction = action,
        rawEntry = rawCanonical,
        wholeStoreCorrupt = false,
    )
}

internal object PendingSubmissionCodec {
    fun encode(
        entries: List<PendingSubmission>,
        preservedRaw: List<JsonElement> = emptyList(),
    ): String {
        val validJson = entries.map { entry ->
            buildJsonObject {
                put("multisig", JsonPrimitive(entry.multisig.value))
                put("index", JsonPrimitive(entry.index.value))
                put("action", JsonPrimitive(entry.action.name))
                put("signer", JsonPrimitive(entry.signer.value))
                put("signature", JsonPrimitive(entry.signature.value))
                put("lastValidBlockHeight", JsonPrimitive(entry.lastValidBlockHeight))
                put("recordedAtMs", JsonPrimitive(entry.recordedAtMs))
            }
        }
        return JsonArray(validJson + preservedRaw).toString()
    }

    fun decodeAll(raw: String): DecodedStore {
        if (raw.isBlank()) return DecodedStore.WholeBlobCorrupt(raw)
        val array = runCatching {
            ContractJson.codec.parseToJsonElement(raw) as? JsonArray
        }.getOrNull() ?: return DecodedStore.WholeBlobCorrupt(raw)

        val valid = mutableListOf<PendingSubmission>()
        val unreadable = mutableListOf<UnreadableEntry>()
        val dispatches = mutableListOf<WalletDispatch>()
        for (element in array) {
            val obj = element as? JsonObject
            if (obj == null) {
                unreadable += UnreadableEntry(
                    raw = element,
                    reason = "A pending submission record on this device is malformed.",
                    multisig = null,
                    index = null,
                    action = null,
                    signer = null,
                    signature = null,
                )
                continue
            }
            when (val decoded = decodeOne(obj)) {
                is DecodeOneResult.Valid -> valid += decoded.submission
                is DecodeOneResult.Dispatch -> dispatches += decoded.dispatch
                is DecodeOneResult.Invalid -> unreadable += decoded.entry
            }
        }
        return DecodedStore.Parsed(valid, unreadable, dispatches)
    }

    fun decode(raw: String): List<PendingSubmission> =
        (decodeAll(raw) as? DecodedStore.Parsed)?.valid ?: emptyList()

    private sealed interface DecodeOneResult {
        data class Valid(val submission: PendingSubmission) : DecodeOneResult
        data class Dispatch(val dispatch: WalletDispatch) : DecodeOneResult
        data class Invalid(val entry: UnreadableEntry) : DecodeOneResult
    }

    private fun stringField(obj: JsonObject, name: String): String? {
        val prim = obj[name] as? JsonPrimitive ?: return null
        return if (prim.isString) prim.content else null
    }

    private fun nonNegativeLongField(obj: JsonObject, name: String): Long? {
        val prim = obj[name] as? JsonPrimitive ?: return null
        if (prim.isString) return null
        val parsed = prim.longOrNull ?: return null
        return parsed.takeIf { it >= 0L }
    }

    private fun decodeOne(obj: JsonObject): DecodeOneResult {
        val multisig = stringField(obj, "multisig")?.let { raw ->
            runCatching {
                Base58.address(raw)
                Address(raw)
            }.getOrNull()
        }
        val index = stringField(obj, "index")?.let { raw ->
            runCatching { U64(raw) }.getOrNull()
        }
        val action = stringField(obj, "action")?.let { raw ->
            SignFlowAction.entries.firstOrNull { it.name == raw }
        }
        val signer = stringField(obj, "signer")?.let { raw ->
            runCatching {
                Base58.address(raw)
                Address(raw)
            }.getOrNull()
        }
        val signature = stringField(obj, "signature")?.let { raw ->
            runCatching {
                Base58.signature(raw)
                Sig(raw)
            }.getOrNull()
        }
        val lastValidBlockHeight = nonNegativeLongField(obj, "lastValidBlockHeight")
            ?.takeIf { it <= PendingSubmission.MAX_SAFE_BLOCK_HEIGHT }
        val recordedAtMs = nonNegativeLongField(obj, "recordedAtMs")

        // A missing signature on any older record stays unreadable. Only the exact tagged,
        // mainnet-scoped schema is eligible for a no-receipt recovery check.
        if ("walletDispatch" in obj) {
            val marker = runCatching {
                WalletDispatch(
                    requireNotNull(multisig), requireNotNull(index), requireNotNull(action), requireNotNull(signer),
                    requireNotNull(lastValidBlockHeight), requireNotNull(nonNegativeLongField(obj, "minimumSlot")),
                    requireNotNull(recordedAtMs), requireNotNull(stringField(obj, "walletDispatch")),
                )
            }.getOrNull()
            if (marker != null && marker.encode() == obj) return DecodeOneResult.Dispatch(marker)
            return DecodeOneResult.Invalid(UnreadableEntry(
                obj, "A wallet handoff record could not be verified.", multisig, index, action, signer, null,
            ))
        }

        val missing = buildList {
            if (multisig == null) add("multisig")
            if (index == null) add("index")
            if (action == null) add("action")
            if (signer == null) add("signer")
            if (signature == null) add("signature")
            if (lastValidBlockHeight == null) add("lastValidBlockHeight")
            if (recordedAtMs == null) add("recordedAtMs")
        }
        if (missing.isNotEmpty()) {
            val detail = "A pending submission record on this device is missing or invalid (${missing.joinToString(", ")})."
            return DecodeOneResult.Invalid(
                UnreadableEntry(
                    raw = obj,
                    reason = detail,
                    multisig = multisig,
                    index = index,
                    action = action,
                    signer = signer,
                    signature = signature,
                ),
            )
        }
        return DecodeOneResult.Valid(
            PendingSubmission(
                multisig = multisig!!,
                index = index!!,
                action = action!!,
                signer = signer!!,
                signature = signature!!,
                lastValidBlockHeight = lastValidBlockHeight!!,
                recordedAtMs = recordedAtMs!!,
            ),
        )
    }
}
