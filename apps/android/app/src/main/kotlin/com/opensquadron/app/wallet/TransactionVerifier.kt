package com.opensquadron.app.wallet

import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.SignIntent

/**
 * The check that stands in front of the wallet. [WalletBridge] calls it on every signing request,
 * with the account the wallet authorized, before the wallet opens. Nothing else in the app can
 * hand bytes to a wallet.
 *
 * Uses the contract [PreparedTx] and [SignIntent] from `opensquadron.chaincore.model`. The native
 * verifier (`apps/android/chaincore/verify`) implements this interface with those types.
 *
 * A verifier must apply `verifyPrepared`'s rule: canonical decode and byte-exact re-encode, size,
 * fee payer and signers equal to [connectedKey], instruction allow-list for the intent's action,
 * PDA re-derivation and the payload hash the screen showed. It never throws for a bad transaction;
 * it answers [VerifierVerdict.Refuse].
 */
fun interface TransactionVerifier {
    fun verify(prepared: PreparedTx, connectedKey: String, intent: SignIntent): VerifierVerdict
}

/** A verifier's answer. */
sealed interface VerifierVerdict {
    /**
     * The transaction passed. [transaction] is the exact wire bytes the verifier decoded and
     * checked; the bridge hands these bytes, and no others, to the wallet.
     */
    class Pass(transaction: ByteArray) : VerifierVerdict {
        private val bytes = transaction.copyOf()
        val transaction: ByteArray get() = bytes.copyOf()
    }

    /** The transaction failed. [code] is a contract `TxRefusalCode`. */
    data class Refuse(val code: String, val message: String) : VerifierVerdict
}
