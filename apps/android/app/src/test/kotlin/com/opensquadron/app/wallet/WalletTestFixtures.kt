package com.opensquadron.app.wallet

import java.io.ByteArrayOutputStream
import java.util.Base64
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.PreparedTxPurpose
import opensquadron.chaincore.model.SignAction
import opensquadron.chaincore.model.SignIntent
import opensquadron.chaincore.model.U64

/** Shared builders for valid Solana wire transactions and contract models in wallet tests. */
internal object WalletTestData {
    fun key(seed: Int): ByteArray = ByteArray(32) { i -> ((seed * 31 + i + 1) and 0xff).toByte() }

    fun signature(seed: Int): ByteArray = ByteArray(64) { i -> ((seed * 17 + i + 1) and 0xff).toByte() }

    fun zeroSignature(): ByteArray = ByteArray(64)

    fun account(seed: Int, label: String? = "Signer $seed"): WalletAccount = WalletAccount(key(seed), label)

    /**
     * Builds a syntactically valid Solana legacy or v0 wire transaction with [signatures] slots,
     * [feePayer] as the first static account key, and an optional [extraData] payload.
     */
    fun buildWireTx(
        feePayer: ByteArray,
        version: TxVersion = TxVersion.Legacy,
        signatures: List<ByteArray> = listOf(zeroSignature()),
        extraData: ByteArray = ByteArray(0),
    ): ByteArray {
        require(feePayer.size == 32)
        require(signatures.isNotEmpty() && signatures.all { it.size == 64 })
        val out = ByteArrayOutputStream()
        writeShortVec(out, signatures.size)
        signatures.forEach { out.write(it) }
        if (version == TxVersion.V0) {
            out.write(0x80)
        }
        // Message header: numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts
        out.write(signatures.size)
        out.write(0)
        out.write(0)
        // Static account keys: 1 key (feePayer)
        writeShortVec(out, 1)
        out.write(feePayer)
        // Recent blockhash (32 bytes)
        out.write(ByteArray(32) { 0x2a })
        // 0 instructions (or extra trailing payload for size tests)
        writeShortVec(out, 0)
        if (version == TxVersion.V0) {
            // 0 address table lookups
            writeShortVec(out, 0)
        }
        if (extraData.isNotEmpty()) out.write(extraData)
        return out.toByteArray()
    }

    fun preparedTx(
        txBytes: ByteArray,
        feePayer: WalletAccount,
        multisig: String = Base58.encode(key(99)),
        purpose: PreparedTxPurpose = PreparedTxPurpose.V_proposal_vote,
        transactionIndex: U64? = U64("1"),
    ): PreparedTx = PreparedTx(
        txB64 = Base64.getEncoder().encodeToString(txBytes),
        purpose = purpose,
        multisig = Address(multisig),
        transactionIndex = transactionIndex,
        feePayer = Address(feePayer.address),
        requiredSigners = listOf(Address(feePayer.address)),
        squadsInstructions = listOf("proposal_approve"),
        preludePrograms = emptyList(),
        computeUnitLimit = 100_000L,
        heapBytes = null,
        lastValidBlockHeight = 300_000_000L,
        sequence = null,
    )

    fun signIntent(
        action: SignAction = SignAction.V_approve,
        multisig: String = Base58.encode(key(99)),
        vaultIndex: Long? = 0L,
        transactionIndex: U64? = U64("1"),
        payloadHash: String = "0".repeat(64),
    ): SignIntent = SignIntent(
        action = action,
        multisig = Address(multisig),
        vaultIndex = vaultIndex,
        transactionIndex = transactionIndex,
        payloadHash = payloadHash,
    )

    private fun writeShortVec(out: ByteArrayOutputStream, value: Int) {
        var remaining = value
        while (true) {
            var elem = remaining and 0x7f
            remaining = remaining ushr 7
            if (remaining == 0) {
                out.write(elem)
                break
            } else {
                elem = elem or 0x80
                out.write(elem)
            }
        }
    }
}
