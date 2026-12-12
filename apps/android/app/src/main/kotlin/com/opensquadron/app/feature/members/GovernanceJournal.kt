package com.opensquadron.app.feature.members

import android.content.Context
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.math.BigInteger
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.SquadronCreation
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda

internal const val PREVIOUS = "Check the previous request before making another change."
internal const val UNREADABLE = "Couldn’t read the saved request. Check its status before signing again."

internal sealed interface JournalKey {
    val key: String
    data class Config(val multisig: String) : JournalKey { override val key = "$SOLANA_MAINNET/config/$multisig" }
    data class Creation(val creator: String) : JournalKey { override val key = "$SOLANA_MAINNET/create/$creator" }
}

/** A recovery reference contains no secret, partial signature, blockhash, member list or wallet token. */
internal data class GovernanceAttempt(
    val creator: String,
    val multisig: String,
    val index: String?,
    val createKey: String?,
    val treasury: String?,
    val payload: String,
    val expires: Long,
    val minSlot: Long,
    val cost: GovernanceCost,
    val signature: Sig? = null,
) {
    val key: JournalKey = if (index == null) JournalKey.Creation(creator) else JournalKey.Config(multisig)
    val transaction get() = index?.let { SquadsPda.transaction(multisig, it).pubkey }
    val proposal get() = index?.let { SquadsPda.proposal(multisig, it).pubkey }

    init {
        Base58.address(creator)
        Base58.address(multisig)
        require(expires in 1..9_007_199_254_740_991L && minSlot in 1..9_007_199_254_740_991L)
        require(payload.matches(Regex("[0-9a-f]{64}")))
        if (index == null) {
            require(createKey != null && treasury != null && GovernancePda.multisig(createKey).pubkey == multisig)
            Base58.address(treasury)
        } else {
            require(index != "0" && proposal != null && createKey == null && treasury == null)
        }
        signature?.let { Base58.signature(it.value) }
    }

    fun encode(): String {
        val text = buildJsonObject {
            put("cluster", SOLANA_MAINNET)
            put("wallet", creator)
            put("multisig", multisig)
            index?.let { put("index", it) }
            createKey?.let { put("key", it) }
            treasury?.let { put("treasury", it) }
            put("intent", payload)
            put("expires", expires)
            put("slot", minSlot)
            put("network", cost.networkFee.toString())
            put("rent", cost.rent.toString())
            put("fee", cost.creationFee.toString())
            signature?.let { put("sig", it.value) }
        }.toString()
        return TransferProposal.sha256Hex(text.toByteArray()) + text
    }

    companion object {
        fun new(review: GovernanceReview, slot: Long): GovernanceAttempt {
            val order = review.state.order
            val creation = order as? SquadronCreation
            return GovernanceAttempt(order.creator, order.multisig, order.index, creation?.createKey, creation?.treasury,
                order.intent().payloadHash, review.block.expires, slot, review.cost)
        }

        fun decode(key: JournalKey, text: String): GovernanceAttempt {
            require(text.length in 65..4096)
            val json = Json.parseToJsonElement(text.substring(64)).jsonObject
            fun field(k: String) = json.getValue(k).jsonPrimitive.content
            val attempt = GovernanceAttempt(
                field("wallet"), field("multisig"), json["index"]?.jsonPrimitive?.content,
                json["key"]?.jsonPrimitive?.content, json["treasury"]?.jsonPrimitive?.content, field("intent"),
                field("expires").toLong(), field("slot").toLong(),
                GovernanceCost(BigInteger(field("network")), BigInteger(field("rent")), BigInteger(field("fee"))),
                json["sig"]?.let { Sig(it.jsonPrimitive.content) },
            )
            require(attempt.key == key && attempt.encode() == text)
            return attempt
        }
    }
}

internal interface GovernanceJournal {
    fun load(key: JournalKey): GovernanceAttempt?
    fun replace(key: JournalKey, expected: GovernanceAttempt?, next: GovernanceAttempt?)
}

internal class DeviceGovernanceJournal(context: Context) : GovernanceJournal {
    private val prefs = context.applicationContext.getSharedPreferences("governance-journal", Context.MODE_PRIVATE)
    override fun load(key: JournalKey): GovernanceAttempt? = synchronized(lock) {
        try {
            prefs.getString(key.key, null)?.let { GovernanceAttempt.decode(key, it) }
        } catch (_: Exception) {
            throw SendStop(UNREADABLE)
        }
    }
    override fun replace(key: JournalKey, expected: GovernanceAttempt?, next: GovernanceAttempt?) = synchronized(lock) {
        ensureTransfer(load(key) == expected, PREVIOUS)
        ensureTransfer(next == null || next.key == key, CHANGED)
        ensureTransfer(prefs.edit().putString(key.key, next?.encode()).commit(),
            "Couldn’t save the confirmation. Check available storage.")
    }
    private companion object { val lock = Any() }
}
