package com.opensquadron.app.wallet

import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean
import opensquadron.chaincore.rpc.Base58 as SolanaAddress

/** One local, member-only SIWS challenge. Callers cannot supply the message or the nonce. */
internal class MemberAlertSignIn private constructor(
    val member: String,
    val multisig: String,
    val issuedAt: Long,
    val nonce: String,
) {
    val expiresAt = issuedAt + 600_000L
    val message: String = """
        app.opensquadron.com wants you to sign in with your Solana account:
        $member

        Manage member alerts for $multisig at $API.

        URI: $APP/
        Version: 1
        Chain ID: mainnet
        Nonce: $nonce
        Issued At: ${Instant.ofEpochMilli(issuedAt)}
        Expiration Time: ${Instant.ofEpochMilli(expiresAt)}
    """.trimIndent()
    private val used = AtomicBoolean()

    fun fresh(now: Long): Boolean = now >= issuedAt && now < issuedAt + 300_000L
    internal fun claim(now: Long): Boolean = fresh(now) && used.compareAndSet(false, true)
    fun matches(account: WalletAccount) = account.address == member
    fun verify(account: WalletAccount, signature: ByteArray): Boolean =
        matches(account) && signature.size == 64 && Ed25519.verify(account.publicKey, message.toByteArray(), signature)

    companion object {
        const val APP = "https://app.opensquadron.com"
        const val API = "https://api.opensquadron.com"

        fun create(member: String, multisig: String, api: String, now: Long): MemberAlertSignIn {
            require(api == API && now in 1L..253_402_299_399_999L)
            for (key in listOf(member, multisig)) {
                require(key.length in 32..44)
                SolanaAddress.address(key)
            }
            val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            return MemberAlertSignIn(member, multisig, now, bytes.joinToString("") { "%02x".format(it) })
        }
    }
}

/** This channel cannot accept arbitrary untrusted bytes or sign a transaction. */
internal interface MemberAlertChannel {
    suspend fun proveMembership(proof: MemberAlertSignIn, account: WalletAccount): ByteArray
}
