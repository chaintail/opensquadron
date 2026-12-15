package com.opensquadron.app.wallet

import java.security.SecureRandom
import java.time.Instant

/** A local proof of control for the key a voter plans to share with a treasury administrator. */
internal class KeyCheck private constructor(
    private val connection: Authorization,
    issued: Long,
    nonce: String,
) : WalletStatement(connection.account.address, issued, 90_000L) {
    // Deliberately outside SIWS. Never accept text, URLs or a challenge from another app.
    override val message = """
        OpenSquadron • Verify my public key
        Account: $member
        App: ${MemberSignIn.APP}
        Local check only. No login, transaction or permissions.
        Challenge: $nonce
        Expires: ${Instant.ofEpochMilli(issued + 90_000L)}
    """.trimIndent()

    suspend fun verifyOnPhone(bridge: WalletBridge, active: () -> Boolean) {
        // Discard the detached signature. It is never exported or used as a session token.
        bridge.authenticateStatement(this, null, connection, System::currentTimeMillis) { active() }
    }

    companion object {
        fun prepare(connection: Authorization): KeyCheck {
            val challenge = ByteArray(16).also { SecureRandom().nextBytes(it) }
            return KeyCheck(connection, System.currentTimeMillis(), Base58.encode(challenge))
        }
    }
}
