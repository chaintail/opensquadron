package com.opensquadron.app.wallet

import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.Test

class MemberAlertSignInTest {
    private val pair = WalletTestData.keyPair(803)
    private val other = WalletTestData.keyPair(804)
    private val now = 1_796_460_000_001L
    private val proof get() = MemberAlertSignIn.create(pair.address, other.address, MemberAlertSignIn.API, now)
    private var grant = pair.account()
    private var returned: (MemberAlertSignIn) -> ByteArray = { pair.sign(it.message.toByteArray()) }
    private var requests = 0
    private val store = MemoryAuthorizationStore(Authorization(null, pair.account(), "kept", null,
        WalletCapabilities(1, setOf(TxVersion.V0), true, false)))
    private val transport = object : WalletTransport, WalletChannel, StatementChannel {
        override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T) = block()
        override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant {
            assertEquals(MemberAlertSignIn.APP, identity.uri)
            assertEquals(SOLANA_MAINNET, chain)
            assertEquals(store.load()?.authToken, authToken)
            return WalletGrant("renewed", listOf(grant), null)
        }
        override suspend fun capabilities(): WalletCapabilities = error("Unexpected capabilities")
        override suspend fun signAndSend(release: Release): ByteArray = error("Unexpected broadcast")
        override suspend fun signTransactions(release: Release): ByteArray = error("Unexpected transaction")
        override suspend fun prove(proof: WalletStatement, account: WalletAccount): ByteArray {
            require(proof is MemberAlertSignIn)
            requests++
            assertEquals(pair.account(), account)
            return returned(proof)
        }
    }
    private val bridge = WalletBridge(transport, TransactionVerifier { _, _, _ -> error("Unexpected transaction") }, store)

    @Test fun agentReviewIsDistinctFromManagingAlertsAndBoundToTheWallet() = runTest {
        val request = MemberSignIn.readAgent(pair.address, other.address, MemberSignIn.API, now)
        assertEquals(MemberPurpose.AgentReview, request.purpose)
        assertTrue(request.message.contains("Read runs and briefings or separately confirm pausing the agent"))
        assertFalse(request.message.contains("Manage member alerts"))
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(request, { now }) { true } }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAgentReview(proof, { now }) { true } }
        assertEquals(0, requests)
        val signed = bridge.authenticateAgentReview(request, { now }) { true }
        assertEquals(Base58.encode(pair.sign(request.message.toByteArray())), signed)
        assertEquals(1, requests)
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAgentReview(request, { now }) { true } }
        val another = MemberSignIn.readAgent(pair.address, other.address, MemberSignIn.API, now)
        returned = { pair.sign(proof.message.toByteArray()) }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAgentReview(another, { now }) { true } }
    }

    @Test fun challengeIsExactFreshAndOriginPinned() {
        val challenge = proof
        assertTrue(challenge.nonce.matches(Regex("[0-9a-f]{32}")))
        assertNotEquals(proof.nonce, challenge.nonce)
        assertEquals(listOf(
            "app.opensquadron.com wants you to sign in with your Solana account:", pair.address, "",
            "Manage member alerts for ${other.address} at https://api.opensquadron.com.", "",
            "URI: https://app.opensquadron.com/", "Version: 1", "Chain ID: mainnet",
            "Nonce: ${challenge.nonce}", "Issued At: ${Instant.ofEpochMilli(now)}",
            "Expiration Time: ${Instant.ofEpochMilli(now + 600_000)}",
        ).joinToString("\n"), challenge.message)
        assertFalse(challenge.fresh(now - 1))
        assertTrue(challenge.fresh(now + 299_999))
        assertFalse(challenge.fresh(now + 300_000))
        assertFailsWith<IllegalArgumentException> {
            MemberAlertSignIn.create(pair.address, other.address, "https://api.opensquadron.com.invalid", now)
        }
        assertFailsWith<IllegalArgumentException> {
            MemberAlertSignIn.create(pair.address, "bad", MemberAlertSignIn.API, now)
        }
    }

    @Test fun verifiedSignatureMatchesReviewedBytesAndTheProofCannotReplay() = runTest {
        val request = proof
        val signature = bridge.authenticateAlerts(request, { now }) { true }
        assertEquals(Base58.encode(pair.sign(request.message.toByteArray())), signature)
        assertEquals("renewed", store.load()?.authToken)
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(request, { now }) { true } }
        assertEquals(1, requests)
    }

    @Test fun rejectsWrongGrantCorruptProofAndChangedContext() = runTest {
        grant = other.account()
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(proof, { now }) { true } }
        assertEquals(0, requests)
        grant = pair.account()
        returned = { other.sign(it.message.toByteArray()) }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(proof, { now }) { true } }
        returned = { pair.sign((it.message + "!").toByteArray()) }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(proof, { now }) { true } }
        var current = true
        returned = { current = false; pair.sign(it.message.toByteArray()) }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(proof, { now }) { current } }
        assertFailsWith<WalletFailure.NotAuthorized> { bridge.authenticateAlerts(proof, { now + 300_000 }) { true } }
        assertEquals(3, requests)
    }
}
