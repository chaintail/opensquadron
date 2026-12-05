package com.opensquadron.app.feature.sign

import android.content.Context
import android.content.SharedPreferences
import com.opensquadron.app.feature.links.InMemoryLinkStore
import com.opensquadron.app.feature.links.LinkKeyValueStore
import com.opensquadron.app.feature.links.PreferencesLinkStore
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58

/** Thrown when a durable [PendingSubmissionStore] cannot flush sending state to disk before broadcast. */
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
        require(lastValidBlockHeight >= 0L) { "lastValidBlockHeight must be nonnegative" }
        require(recordedAtMs >= 0L) { "recordedAtMs must be nonnegative" }
    }
}

/**
 * Persists in-flight verified signed transactions across process death so Back, a timeout, or a
 * restart can never start a second wallet session for the same action until both RPC endpoints
 * decide whether the first transaction landed or expired.
 *
 * Every entry is keyed by `(multisig, index, action, signer)` so a wallet switch or another
 * squadron cannot attribute one member's pending approval to another or block independent voters.
 */
interface PendingSubmissionStore {
    fun load(multisig: Address, index: U64, action: SignFlowAction, signer: Address): PendingSubmission?
    fun loadForProposal(multisig: Address, index: U64, signer: Address): List<PendingSubmission>
    fun loadPendingExecutions(multisig: Address, index: U64): List<PendingSubmission>
    fun save(submission: PendingSubmission)
    fun clear(multisig: Address, index: U64, action: SignFlowAction, signer: Address)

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
 * Returns any unsettled [PendingSubmission] that must be reconciled across both endpoints before
 * starting a new wallet session for `(multisig, index, action, signer)`.
 *
 * Vote conflicts (`Approve`, `Reject`, `Cancel`, and the vote leg of `ApproveAndExecute`) are
 * strictly scoped to `pending.signer == signer`. Execution conflicts (`Execute`, `ApproveAndExecute`)
 * also detect an in-flight execution on the same `(multisig, index)` by another member so the
 * caller can reconcile it without attributing another member's transaction to [signer].
 */
internal fun PendingSubmissionStore.findConflicting(
    multisig: Address,
    index: U64,
    action: SignFlowAction,
    signer: Address,
): PendingSubmission? {
    load(multisig, index, action, signer)?.let { return it }
    val ownRelated = when (action) {
        SignFlowAction.Approve -> listOf(SignFlowAction.ApproveAndExecute)
        SignFlowAction.Execute -> listOf(SignFlowAction.ApproveAndExecute)
        SignFlowAction.ApproveAndExecute -> listOf(SignFlowAction.Approve, SignFlowAction.Execute)
        SignFlowAction.Reject, SignFlowAction.Cancel -> emptyList()
    }
    ownRelated.firstNotNullOfOrNull { load(multisig, index, it, signer) }?.let { return it }
    if (action.executesProposal) {
        loadPendingExecutions(multisig, index).firstOrNull()?.let { return it }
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
    ): PendingSubmission? = readAll().firstOrNull {
        it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
    }

    @Synchronized
    override fun loadForProposal(
        multisig: Address,
        index: U64,
        signer: Address,
    ): List<PendingSubmission> = readAll().filter {
        it.multisig == multisig && it.index == index && it.signer == signer
    }

    @Synchronized
    override fun loadPendingExecutions(
        multisig: Address,
        index: U64,
    ): List<PendingSubmission> = readAll().filter {
        it.multisig == multisig && it.index == index && it.action.executesProposal
    }

    @Synchronized
    override fun save(submission: PendingSubmission) {
        val updated = readAll()
            .filterNot {
                it.multisig == submission.multisig &&
                    it.index == submission.index &&
                    it.action == submission.action &&
                    it.signer == submission.signer
            } + submission
        writeAll(updated)
    }

    @Synchronized
    override fun clear(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ) {
        val remaining = readAll().filterNot {
            it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
        }
        writeAll(remaining)
    }

    private fun readAll(): List<PendingSubmission> {
        val raw = store.getString(STORAGE_KEY) ?: return emptyList()
        return PendingSubmissionCodec.decode(raw)
    }

    private fun writeAll(entries: List<PendingSubmission>) {
        if (entries.isEmpty()) {
            store.remove(STORAGE_KEY)
        } else {
            store.putString(STORAGE_KEY, PendingSubmissionCodec.encode(entries))
        }
    }

    companion object {
        const val STORAGE_KEY: String = "sign.pendingSubmissions.v1"
    }
}

/**
 * Device-local private [SharedPreferences] store for [PendingSubmission] records. Uses synchronous
 * `commit()` and verifies its return value so a failed disk flush throws
 * [PendingSubmissionPersistenceException] and aborts before network broadcast starts. App backup
 * is disabled in the manifest; records hold only public signatures and proposal identifiers, never
 * keys or authorization tokens.
 */
class PreferencesPendingSubmissionStore internal constructor(
    private val prefs: SharedPreferences,
) : PendingSubmissionStore {

    constructor(
        context: Context,
        fileName: String = DEFAULT_FILE,
    ) : this(context.applicationContext.getSharedPreferences(fileName, Context.MODE_PRIVATE))

    @Synchronized
    override fun load(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ): PendingSubmission? = readAll().firstOrNull {
        it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
    }

    @Synchronized
    override fun loadForProposal(
        multisig: Address,
        index: U64,
        signer: Address,
    ): List<PendingSubmission> = readAll().filter {
        it.multisig == multisig && it.index == index && it.signer == signer
    }

    @Synchronized
    override fun loadPendingExecutions(
        multisig: Address,
        index: U64,
    ): List<PendingSubmission> = readAll().filter {
        it.multisig == multisig && it.index == index && it.action.executesProposal
    }

    @Synchronized
    override fun save(submission: PendingSubmission) {
        val updated = readAll()
            .filterNot {
                it.multisig == submission.multisig &&
                    it.index == submission.index &&
                    it.action == submission.action &&
                    it.signer == submission.signer
            } + submission
        writeAll(updated)
    }

    @Synchronized
    override fun clear(
        multisig: Address,
        index: U64,
        action: SignFlowAction,
        signer: Address,
    ) {
        val remaining = readAll().filterNot {
            it.multisig == multisig && it.index == index && it.action == action && it.signer == signer
        }
        writeAll(remaining)
    }

    private fun readAll(): List<PendingSubmission> {
        val raw = prefs.getString(KeyValuePendingSubmissionStore.STORAGE_KEY, null) ?: return emptyList()
        return PendingSubmissionCodec.decode(raw)
    }

    private fun writeAll(entries: List<PendingSubmission>) {
        val editor = prefs.edit()
        if (entries.isEmpty()) {
            editor.remove(KeyValuePendingSubmissionStore.STORAGE_KEY)
        } else {
            editor.putString(
                KeyValuePendingSubmissionStore.STORAGE_KEY,
                PendingSubmissionCodec.encode(entries),
            )
        }
        if (!editor.commit()) {
            throw PendingSubmissionPersistenceException(
                "Could not persist pending submission state before broadcast.",
            )
        }
    }

    companion object {
        const val DEFAULT_FILE: String = "com.opensquadron.app.sign"
    }
}

internal object PendingSubmissionCodec {
    fun encode(entries: List<PendingSubmission>): String {
        val array = JsonArray(
            entries.map { entry ->
                buildJsonObject {
                    put("multisig", JsonPrimitive(entry.multisig.value))
                    put("index", JsonPrimitive(entry.index.value))
                    put("action", JsonPrimitive(entry.action.name))
                    put("signer", JsonPrimitive(entry.signer.value))
                    put("signature", JsonPrimitive(entry.signature.value))
                    put("lastValidBlockHeight", JsonPrimitive(entry.lastValidBlockHeight))
                    put("recordedAtMs", JsonPrimitive(entry.recordedAtMs))
                }
            },
        )
        return array.toString()
    }

    fun decode(raw: String): List<PendingSubmission> {
        if (raw.isBlank()) return emptyList()
        val array = runCatching {
            ContractJson.codec.parseToJsonElement(raw).jsonArray
        }.getOrNull() ?: return emptyList()
        return array.mapNotNull { element ->
            val obj = element as? JsonObject ?: return@mapNotNull null
            decodeOne(obj)
        }
    }

    private fun decodeOne(obj: JsonObject): PendingSubmission? {
        val multisigStr = obj["multisig"]?.jsonPrimitive?.contentOrNull ?: return null
        val indexStr = obj["index"]?.jsonPrimitive?.contentOrNull ?: return null
        val actionName = obj["action"]?.jsonPrimitive?.contentOrNull ?: return null
        val signerStr = obj["signer"]?.jsonPrimitive?.contentOrNull ?: return null
        val sigStr = obj["signature"]?.jsonPrimitive?.contentOrNull ?: return null
        val lastValidBlockHeight = obj["lastValidBlockHeight"]?.jsonPrimitive?.longOrNull ?: return null
        val recordedAtMs = obj["recordedAtMs"]?.jsonPrimitive?.longOrNull ?: return null
        val action = SignFlowAction.entries.firstOrNull { it.name == actionName } ?: return null
        if (lastValidBlockHeight < 0L || recordedAtMs < 0L) return null
        return runCatching {
            Base58.address(multisigStr)
            Base58.address(signerStr)
            Base58.signature(sigStr)
            PendingSubmission(
                multisig = Address(multisigStr),
                index = U64(indexStr),
                action = action,
                signer = Address(signerStr),
                signature = Sig(sigStr),
                lastValidBlockHeight = lastValidBlockHeight,
                recordedAtMs = recordedAtMs,
            )
        }.getOrNull()
    }
}
