package com.opensquadron.app.feature.swap

import android.content.Context
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.squadrons.SquadronDirectory
import com.opensquadron.app.wallet.SOLANA_MAINNET
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.TransferProposal

internal const val WRONG_WALLET = "Connect the wallet that started this swap to check its status."

/** Public confirmation references only. No swap bytes, blockhash, wallet token or quote history. */
internal data class PendingSwap(
    val proposal: SwapReceipt,
    val expires: Long,
    val minSlot: Long,
    val signature: Sig? = null,
) {
    init {
        require(expires in 1..9_007_199_254_740_991L && minSlot in 1..9_007_199_254_740_991L)
        signature?.let { Base58.signature(it.value) }
    }

    fun encode(): String {
        val row = buildJsonObject {
            put("cluster", SOLANA_MAINNET)
            put("multisig", proposal.multisig)
            put("creator", proposal.creator)
            put("index", proposal.index)
            put("vault", proposal.vaultIndex)
            put("hash", proposal.digest)
            put("expires", expires)
            put("slot", minSlot)
            signature?.let { put("signature", it.value) }
        }.toString()
        return TransferProposal.sha256Hex(row.toByteArray()) + row
    }

    companion object {
        fun decode(text: String, multisig: String): PendingSwap {
            require(text.length in 65..2048)
            val row = Json.parseToJsonElement(text.drop(64)).jsonObject
            fun field(key: String) = row.getValue(key).jsonPrimitive.content
            require(field("cluster") == SOLANA_MAINNET && field("multisig") == multisig)
            val receipt = SwapReceipt(multisig, field("index"), field("creator"), field("vault").toInt(), field("hash"))
            return PendingSwap(receipt, field("expires").toLong(), field("slot").toLong(),
                row["signature"]?.let { Sig(it.jsonPrimitive.content) }).also { require(it.encode() == text) }
        }
    }
}

internal interface SwapJournal {
    fun load(multisig: String): PendingSwap?
    fun update(multisig: String, expected: PendingSwap?, next: PendingSwap?)
}

internal class DeviceSwapJournal(context: Context) : SwapJournal {
    private val directory = SquadronDirectory(context.applicationContext)
    private val prefs = context.applicationContext.getSharedPreferences("swap-receipts", Context.MODE_PRIVATE)
    private fun key(multisig: String) = "$SOLANA_MAINNET/$multisig"

    override fun load(multisig: String): PendingSwap? = synchronized(lock) {
        try {
            prefs.getString(key(multisig), null)?.let { PendingSwap.decode(it, multisig) }
        } catch (_: Exception) {
            throw SendStop("The saved swap receipt is unreadable. Check proposal history before trying again.")
        }
    }

    override fun update(multisig: String, expected: PendingSwap?, next: PendingSwap?) = synchronized(lock) {
        ensureTransfer(load(multisig) == expected, SWAP_PENDING)
        val current = directory.session()
        val rows = listOfNotNull(expected, next)
        ensureTransfer(rows.isNotEmpty() && current.active?.value == multisig &&
            rows.all { it.proposal.multisig == multisig && it.proposal.creator == current.member?.value }, WRONG_WALLET)
        if (expected != null && next != null) require(expected.proposal == next.proposal &&
            expected.signature == null && next.signature != null && expected.expires == next.expires &&
            expected.minSlot <= next.minSlot)
        ensureTransfer(prefs.edit().putString(key(multisig), next?.encode()).commit(),
            "Couldn’t save the swap receipt. Check storage before trying again.")
    }

    private companion object { val lock = Any() }
}
