package com.opensquadron.app.wallet

import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant

private const val LIFE_MS = 90_000L

/** Debug only. This is deliberately outside the SIWS grammar and cannot create a web session. */
internal class LocalSignIn private constructor(
    private val reviewed: Authorization,
    issued: Long,
    private val started: Long,
    nonce: String,
) : WalletStatement(reviewed.account.address, issued, LIFE_MS) {
    override val message = """
        OpenSquadron local wallet rehearsal
        Origin: ${MemberSignIn.APP}
        Account: $member
        Network: $SOLANA_MAINNET
        Purpose: Check this wallet on this phone only.
        No transaction, permissions or server sign-in.
        Nonce: $nonce
        Issued: ${Instant.ofEpochMilli(issued)}
        Expires: ${Instant.ofEpochMilli(issued + LIFE_MS)}
    """.trimIndent()

    fun remaining(now: Long, elapsed: Long): Long {
        if (!fresh(now) || elapsed < started) return 0
        return (LIFE_MS - maxOf(now - issuedAt, elapsed - started)).coerceAtLeast(0L)
    }

    fun unchanged(current: Authorization?) = current == reviewed

    suspend fun confirm(
        bridge: WalletBridge,
        now: () -> Long,
        elapsed: () -> Long,
        valid: suspend () -> Boolean,
    ): LocalReceipt {
        // No signed payload, message, grant or account enters an export.
        val signed = bridge.authenticateStatement(this, null, reviewed, now) {
            valid() && remaining(now(), elapsed()) > 0
        }
        if (!valid() || bridge.authorization != signed.connection || remaining(now(), elapsed()) == 0L) {
            throw WalletFailure.NotAuthorized()
        }
        val digest = MessageDigest.getInstance("SHA-256").digest(signed.signature.toByteArray())
            .joinToString("") { "%02x".format(it) }
        return LocalReceipt(now(), digest, signed.connection)
    }

    companion object {
        fun prepare(connection: Authorization, now: Long, elapsed: Long): LocalSignIn {
            require(connection.walletPackage == WalletApp.SEED_VAULT_PACKAGE && connection.authToken.isNotBlank())
            require(AppIdentity.Ours.uri == MemberSignIn.APP && now in 1..253_402_299_399_999L && elapsed >= 0L)
            val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            return LocalSignIn(connection, now, elapsed, bytes.joinToString("") { "%02x".format(it) })
        }
    }
}

internal class LocalReceipt(val at: Long, val fingerprint: String, private val grant: Authorization) {
    val capabilities get() = grant.capabilities
    fun unchanged(current: Authorization?) = current == grant
}
