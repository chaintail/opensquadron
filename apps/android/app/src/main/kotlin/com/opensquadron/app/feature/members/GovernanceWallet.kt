package com.opensquadron.app.feature.members

import android.content.Context
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.wallet.Ed25519
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.SignRoute
import com.opensquadron.app.wallet.TransactionVerifier
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.VerifierVerdict
import com.opensquadron.app.wallet.WalletBridge
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.GovernanceEnvelope
import opensquadron.chaincore.tx.create.SquadronCreation

/** A single use, device-local signer for the new squadron's public creation key. */
internal fun interface CreationSigner { fun signCreation(message: ByteArray): ByteArray }

internal fun GovernanceReview.envelope(signer: CreationSigner?): GovernanceEnvelope {
    val transaction = state.order
    val signature = if (transaction is SquadronCreation) {
        val message = transaction.transaction(block.hash).message
        val partial = requireNotNull(signer).signCreation(message.copyOf())
        ensureTransfer(Ed25519.verify(Base58.address(transaction.createKey), message, partial), CHANGED)
        partial
    } else {
        require(signer == null)
        null
    }
    return GovernanceEnvelope(transaction, block.hash, block.expires, signature)
}

internal fun interface GovernanceWallet {
    suspend fun sign(envelope: GovernanceEnvelope, active: () -> Boolean, recheck: suspend () -> Boolean): SignOutcome
}

internal class DeviceGovernanceWallet(private val app: Context) : GovernanceWallet {
    override suspend fun sign(envelope: GovernanceEnvelope, active: () -> Boolean, recheck: suspend () -> Boolean): SignOutcome {
        val expected = envelope.order
        val verifier = TransactionVerifier { prepared, account, intent ->
            val wire = envelope.checkedWire(prepared, account, intent)
            if (wire != null && active()) VerifierVerdict.Pass(wire)
            else VerifierVerdict.Refuse("declarationMismatch", "This request no longer matches the review.")
        }
        val bridge = WalletBridge(
            MwaWalletTransport.Main, verifier, PreferencesAuthorizationStore(app), trips = AppLock.Main,
            beforeRelease = { prepared, intent ->
                active() && envelope.checkedWire(prepared, expected.creator, intent) != null && recheck() && active()
            },
        )
        return bridge.sign(envelope.prepared(), expected.intent(), SignRoute.SignOnly)
    }
}

internal fun verifiedGovernanceSignature(envelope: GovernanceEnvelope, signed: SignOutcome.Signed): Sig {
    val message = "The wallet returned a different transaction or signature."
    val expected = envelope.wire()
    val bytes = signed.transaction()
    val parsed = TransactionWire.parse(bytes) ?: throw SendStop(message)
    val signers = envelope.order.transaction(envelope.blockhash).requiredSigners
    // Only the empty first signature may change. This also binds the temporary create signature.
    ensureTransfer(bytes.size == expected.size && bytes.first() == expected.first() &&
        bytes.copyOfRange(65, bytes.size).contentEquals(expected.copyOfRange(65, expected.size)) &&
        parsed.signatures.size == signers.size && parsed.signerKeys.size == signers.size &&
        Base58.encode(parsed.signatures[0]) == signed.signature, message)
    signers.forEachIndexed { index, signer ->
        val key = Base58.address(signer)
        ensureTransfer(key.contentEquals(parsed.signerKeys[index]) &&
            Ed25519.verify(key, parsed.message, parsed.signatures[index]), message)
    }
    return Sig(signed.signature)
}
