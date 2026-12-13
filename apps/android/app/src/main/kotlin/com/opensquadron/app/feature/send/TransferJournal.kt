package com.opensquadron.app.feature.send

import android.content.Context
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.math.BigInteger
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import opensquadron.chaincore.tx.create.TransferProposal

/**
 * One unresolved attempt per squadron across all vaults and wallets. Never save a blockhash,
 * private memo, transaction bytes, wallet token or credential. The compact message excludes memo.
 */
internal data class PendingTransfer(
    val proposal: TransferProposal,
    val expires: Long,
    val minSlot: Long,
    val cost: ProposalCost,
    val signature: Sig? = null,
) {
    init {
        require(proposal.memo == null && expires in 1..9_007_199_254_740_991L && minSlot in 1..9_007_199_254_740_991L)
        require(listOf(cost.fee, cost.proposalRent, cost.tokenRent).all { it.signum() >= 0 && it.bitLength() <= 64 })
        signature?.let { Base58.signature(it.value) }
    }

    fun encode(): String {
        val row = buildJsonObject {
            put("cluster", SOLANA_MAINNET)
            put("multisig", proposal.multisig)
            put("index", proposal.index)
            put("vault", proposal.vaultIndex)
            put("creator", proposal.creator)
            put("recipient", proposal.recipient)
            put("amount", proposal.amountRaw)
            val asset = proposal.asset
            if (asset is TransferAsset.Token) {
                put("program", asset.program)
                put("mint", asset.mint)
                put("decimals", asset.decimals)
                put("create", asset.createRecipientAccount)
            }
            // Leave the original single-recipient receipt byte-for-byte compatible.
            proposal.additional?.let { more ->
                more.repeatedRequest?.let { put("repeatedRequest", it) }
                more.mixedRequest?.let { put("mixedRequest", it) }
                put("additional", buildJsonArray {
                    for (line in more.lines) add(buildJsonObject {
                        put("recipient", line.recipient)
                        put("amount", line.amountRaw)
                        put("create", line.createRecipientAccount)
                        when (val unit = line.alternateAsset) {
                            null -> Unit
                            TransferAsset.Sol -> put("unit", "SOL")
                            is TransferAsset.Token -> {
                                put("unit", unit.mint)
                                put("decimals", unit.decimals)
                                put("program", unit.program)
                            }
                        }
                    })
                })
            }
            put("expires", expires)
            put("minSlot", minSlot)
            put("fee", cost.fee.toString())
            put("rent", cost.proposalRent.toString())
            put("tokenRent", cost.tokenRent.toString())
            signature?.let { put("signature", it.value) }
        }.toString()
        return TransferProposal.sha256Hex(row.toByteArray()) + row
    }

    companion object {
        fun decode(text: String, multisig: String): PendingTransfer {
            require(text.length in 65..4096)
            val row = Json.parseToJsonElement(text.substring(64)).jsonObject
            fun field(key: String) = row.getValue(key).jsonPrimitive.content
            require(field("cluster") == SOLANA_MAINNET && field("multisig") == multisig)
            val asset = if ("mint" in row) TransferAsset.Token(field("mint"), field("decimals").toInt(),
                field("program"), field("create").toBooleanStrict()) else TransferAsset.Sol
            val additional = row["additional"]?.jsonArray?.map { value ->
                val line = value.jsonObject
                val unit = when (val mint = line["unit"]?.jsonPrimitive?.content) {
                    null -> null
                    "SOL" -> TransferAsset.Sol
                    else -> TransferAsset.Token(mint, line.getValue("decimals").jsonPrimitive.content.toInt(),
                        line.getValue("program").jsonPrimitive.content, false)
                }
                TransferLine(line.getValue("recipient").jsonPrimitive.content,
                    line.getValue("amount").jsonPrimitive.content,
                    line.getValue("create").jsonPrimitive.content.toBooleanStrict(), unit)
            }?.let { lines ->
                when {
                    "mixedRequest" in row -> AdditionalPayments.importedMixed(lines, field("mixedRequest"), "repeatedRequest" in row)
                    "repeatedRequest" in row -> AdditionalPayments.importedRepeats(lines, field("repeatedRequest"))
                    else -> AdditionalPayments(lines)
                }
            }
            val record = PendingTransfer(
                TransferProposal(multisig, field("index"), field("vault").toInt(), field("creator"), field("recipient"),
                    asset, field("amount"), additional = additional),
                field("expires").toLong(), field("minSlot").toLong(),
                ProposalCost(BigInteger(field("fee")), BigInteger(field("rent")), BigInteger(field("tokenRent"))),
                row["signature"]?.let { Sig(it.jsonPrimitive.content) },
            )
            require(record.encode() == text)
            return record
        }
    }
}

internal interface TransferJournal {
    fun load(multisig: String): PendingTransfer?
    fun update(multisig: String, expected: PendingTransfer?, next: PendingTransfer?)
}

internal class DeviceTransferJournal(context: Context) : TransferJournal {
    private val prefs = context.applicationContext.getSharedPreferences("transfer-receipts", Context.MODE_PRIVATE)
    private fun key(multisig: String) = "$SOLANA_MAINNET/$multisig"

    override fun load(multisig: String): PendingTransfer? = synchronized(lock) {
        try {
            prefs.getString(key(multisig), null)?.let { PendingTransfer.decode(it, multisig) }
        } catch (_: Exception) {
            throw SendStop("The saved confirmation is unreadable. Check proposal history before trying again.")
        }
    }

    override fun update(multisig: String, expected: PendingTransfer?, next: PendingTransfer?) = synchronized(lock) {
        ensureTransfer(load(multisig) == expected, "A previous transfer needs a status check.")
        require(next == null || next.proposal.multisig == multisig)
        val ok = prefs.edit().putString(key(multisig), next?.encode()).commit()
        ensureTransfer(ok, "Couldn’t save the transfer status. Check storage before trying again.")
    }

    private companion object { val lock = Any() }
}
