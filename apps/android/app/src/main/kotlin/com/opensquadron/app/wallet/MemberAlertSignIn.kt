package com.opensquadron.app.wallet

import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean
import opensquadron.chaincore.rpc.Base58 as SolanaAddress

internal enum class MemberPurpose(internal val statement: String) {
    Alerts("Manage member alerts"),
    AgentReview("Read runs and briefings or separately confirm pausing the agent"),
}

/**
 * Every detached message has a fixed template, a single use and an account. The local key check
 * is separate from the two server sign-in purposes. No free-form signing entry exists.
 */
internal sealed class WalletStatement(val member: String, val issuedAt: Long, private val lifetime: Long) {
    abstract val message: String
    private val used = AtomicBoolean()
    fun fresh(now: Long): Boolean = now >= issuedAt && now < issuedAt + lifetime
    internal fun claim(now: Long): Boolean = fresh(now) && used.compareAndSet(false, true)
    fun matches(account: WalletAccount) = account.address == member
    fun verify(account: WalletAccount, signature: ByteArray): Boolean =
        matches(account) && signature.size == 64 && Ed25519.verify(account.publicKey, message.toByteArray(), signature)
}

/** One local, member-only SIWS challenge. Callers cannot supply the statement or the nonce. */
internal class MemberSignIn private constructor(
    member: String,
    val multisig: String,
    issuedAt: Long,
    val nonce: String,
    val purpose: MemberPurpose,
) : WalletStatement(member, issuedAt, 300_000L) {
    val expiresAt = issuedAt + 600_000L
    override val message: String = """
        app.opensquadron.com wants you to sign in with your Solana account:
        $member

        ${purpose.statement} for $multisig at $API.

        URI: $APP/
        Version: 1
        Chain ID: mainnet
        Nonce: $nonce
        Issued At: ${Instant.ofEpochMilli(issuedAt)}
        Expiration Time: ${Instant.ofEpochMilli(expiresAt)}
    """.trimIndent()

    companion object {
        const val APP = "https://app.opensquadron.com"
        const val API = "https://api.opensquadron.com"

        fun create(member: String, multisig: String, api: String, now: Long): MemberSignIn =
            issue(member, multisig, api, now, MemberPurpose.Alerts)

        fun readAgent(member: String, multisig: String, api: String, now: Long): MemberSignIn =
            issue(member, multisig, api, now, MemberPurpose.AgentReview)

        private fun issue(member: String, multisig: String, api: String, now: Long, purpose: MemberPurpose): MemberSignIn {
            require(api == API && now in 1L..253_402_299_399_999L)
            for (key in listOf(member, multisig)) {
                require(key.length in 32..44)
                SolanaAddress.address(key)
            }
            val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            return MemberSignIn(member, multisig, now, bytes.joinToString("") { "%02x".format(it) }, purpose)
        }
    }
}

internal typealias MemberAlertSignIn = MemberSignIn

/** This channel cannot accept arbitrary untrusted bytes or sign a transaction. */
internal interface StatementChannel {
    suspend fun prove(proof: WalletStatement, account: WalletAccount): ByteArray
}
