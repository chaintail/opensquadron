package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64

/**
 * A defensive vote may be submitted inside the wallet. Record the possibility before releasing
 * any bytes. This is neither a signed payload nor evidence that a transaction reached the chain.
 */
data class WalletDispatch(
    val multisig: Address,
    val index: U64,
    val action: SignFlowAction,
    val signer: Address,
    val lastValidBlockHeight: Long,
    val minimumSlot: Long,
    val recordedAtMs: Long,
    val attempt: String = UUID.randomUUID().toString(),
) {
    init {
        require(action == SignFlowAction.Reject || action == SignFlowAction.Cancel)
        require(index.value.toULong() > 0uL && UUID.fromString(attempt).toString() == attempt)
        require(lastValidBlockHeight in 1L..PendingSubmission.MAX_SAFE_BLOCK_HEIGHT)
        require(minimumSlot in 0L..PendingSubmission.MAX_SAFE_BLOCK_HEIGHT && recordedAtMs >= 0L)
    }

    internal fun encode(): JsonObject = buildJsonObject {
        put("walletDispatch", JsonPrimitive(attempt))
        put("network", JsonPrimitive(SOLANA_MAINNET))
        put("multisig", JsonPrimitive(multisig.value))
        put("index", JsonPrimitive(index.value))
        put("action", JsonPrimitive(action.name))
        put("signer", JsonPrimitive(signer.value))
        put("lastValidBlockHeight", JsonPrimitive(lastValidBlockHeight))
        put("minimumSlot", JsonPrimitive(minimumSlot))
        put("recordedAtMs", JsonPrimitive(recordedAtMs))
    }
}

/** The inbox receives no signatures, signer keys, wallet names or saved RPC details. */
data class SubmissionNotice(
    val index: U64,
    val action: SignFlowAction,
    val state: State,
) {
    enum class State { Receipt, MemoryOnly, NoReceipt, OtherExecution, Unreadable }
}
