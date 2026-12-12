package com.opensquadron.app.feature.devicecheck

import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.seeker.SeekerHelp
import com.opensquadron.app.feature.seeker.WalletList
import com.opensquadron.app.feature.seeker.seekerHelp
import com.opensquadron.app.feature.seeker.seekerPhone
import com.opensquadron.app.wallet.*
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Test

private const val NOW = 1_796_460_000_001L

/** Only in-process Ed25519 keypairs, discarded with the test VM. No wallet intents or network. */
internal class Lab : WalletTransport, WalletChannel, StatementChannel {
    val pair = WalletTestData.keyPair(1101)
    val other = WalletTestData.keyPair(1102)
    val seed = WalletApp(WalletApp.SEED_VAULT_PACKAGE, WalletApp.SEED_VAULT_WALLET, true)
    val info = WalletList(listOf(seed))
    val caps = WalletCapabilities(1, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
    val initial = Authorization(seed.packageName, pair.account(), "ephemeral-token", null, caps.copy(signTransactions = false))
    val store = MemoryAuthorizationStore(initial)
    val bridge = WalletBridge(this, TransactionVerifier { _, _, _ -> error("No transaction review") }, store)
    var elapsed = 400L
    var clock = NOW
    var current = true
    var renewed = WalletGrant("rotated", listOf(pair.account()), null)
    var associations = 0
    var proofs = 0
    var onCaps: suspend () -> Unit = {}
    var onGrant: suspend () -> Unit = {}
    var reply: suspend (WalletStatement) -> ByteArray = { pair.sign(it.message.toByteArray()) }
    val gate = Rehearsal(bridge, { current }, { clock }, { elapsed })
    fun review(): LocalSignIn {
        gate.start(requireNotNull(bridge.authorization))
        return requireNotNull(gate.review)
    }
    override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
        associations++
        assertEquals(seed.packageName, target.packageName)
        return block()
    }
    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant {
        assertEquals(MemberSignIn.APP, identity.uri)
        assertEquals(SOLANA_MAINNET, chain)
        assertEquals(store.load()?.authToken, authToken)
        assertNotNull(authToken)
        onGrant()
        return renewed
    }
    override suspend fun capabilities(): WalletCapabilities { onCaps(); return caps }
    override suspend fun prove(proof: WalletStatement, account: WalletAccount): ByteArray {
        assertTrue(proof is LocalSignIn)
        assertEquals(pair.account(), account)
        proofs++
        return reply(proof)
    }
    override suspend fun signAndSend(release: Release): ByteArray = error("Unexpected broadcast")
    override suspend fun signTransactions(release: Release): ByteArray = error("Unexpected transaction")
}

class DeviceCheckTest {
    private val phone = PhoneStatus(Push.Off, Links.Verified)

    @Test fun exactDeviceAndSystemPackageRequiredForASeekerMark() {
        val lab = Lab()
        assertTrue(seekerPhone("Seeker", "Solana Mobile Inc."))
        assertTrue(seekerPhone("SEEKER", "Solana Mobile"))
        assertFalse(seekerPhone("Seeker Lite", "Solana Mobile Inc."))
        assertFalse(seekerPhone("Seeker", "Not Solana Mobile Inc."))
        assertFalse(seekerPhone("Saga", "Solana Mobile"))
        assertNull(seekerHelp(false, lab.info, null))
        assertNull(seekerHelp(true, null, null))
        assertNull(seekerHelp(true, WalletList(emptyList(), true), null))
        for (fake in listOf(lab.seed.copy(preinstalled = false), lab.seed.copy(packageName = "another.app"),
            lab.seed.copy(label = "Seed Vault Wallet\u200b"))) {
            assertNull(WalletList(listOf(fake)).seedWallet)
            assertEquals(Eligibility.Missing, eligibility(true, WalletList(listOf(fake)), LockState.Unlocked, lab.initial))
        }
    }

    @Test fun setupAndCapabilityHintsFollowTheCurrentWalletOnly() {
        val l = Lab()
        val absent = WalletList(emptyList())
        assertEquals(SeekerHelp.Setup, seekerHelp(true, absent, null))
        assertEquals(SeekerHelp.Choose, seekerHelp(true, l.info, null))
        assertEquals(SeekerHelp.Unavailable, seekerHelp(true, absent, l.initial))
        assertNull(seekerHelp(true, l.info, l.initial.copy(walletPackage = "other")))
        assertEquals(SeekerHelp.SignOnlyMissing, seekerHelp(true, l.info, l.initial))
        val legacy = l.caps.copy(versions = setOf(TxVersion.Legacy))
        assertEquals(SeekerHelp.VersionMissing, seekerHelp(true, l.info, l.initial.copy(capabilities = legacy)))
        assertEquals(SeekerHelp.Connected, seekerHelp(true, l.info, l.initial.copy(capabilities = l.caps)))
        assertEquals(Eligibility.WrongPhone, eligibility(false, l.info, LockState.Unlocked, l.initial))
        assertEquals(Eligibility.Locked, eligibility(true, l.info, LockState.NoScreenLock, l.initial))
        assertEquals(Eligibility.Locked, eligibility(true, l.info, LockState.Locked, l.initial))
        assertEquals(Eligibility.Connect, eligibility(true, l.info, LockState.Unlocked, null))
        assertEquals(Eligibility.Ready, eligibility(true, l.info, LockState.Unlocked, l.initial))
    }

    @Test fun singleUsePromptIsBoundToOriginAccountNetworkAndTimeButCannotSignInToAService() {
        val l = Lab()
        val check = l.review()
        val lines = check.message.lines()
        assertEquals("OpenSquadron local wallet rehearsal", lines.first())
        assertEquals("Origin: https://app.opensquadron.com", lines[1])
        assertEquals("Account: ${l.pair.address}", lines[2])
        assertEquals("Network: solana:mainnet", lines[3])
        assertTrue(lines[6].matches(Regex("Nonce: [0-9a-f]{32}")))
        assertEquals("Issued: ${Instant.ofEpochMilli(NOW)}", lines[7])
        assertEquals("Expires: ${Instant.ofEpochMilli(NOW + 90_000L)}", lines[8])
        assertFalse(check.message.contains("wants you to sign in"))
        assertFalse(check.message.contains("ephemeral-token"))
        assertEquals(0, l.associations)
        l.gate.clear()
        assertNotEquals(check.message, l.review().message)
        assertFailsWith<IllegalArgumentException> { LocalSignIn.prepare(l.initial.copy(walletPackage = "other"), NOW, 1) }
    }

    @Test fun exactDetachedSignatureVerifiesOnceAndFreshCapabilitiesAreReported() = runTest {
        val l = Lab()
        val check = l.review()
        l.gate.confirm(check)
        val proof = assertNotNull(l.gate.receipt)
        assertTrue(proof.unchanged(l.store.load()))
        assertEquals(l.caps, proof.capabilities)
        assertEquals("rotated", l.store.load()?.authToken)
        assertTrue(proof.fingerprint.matches(Regex("[a-f0-9]{64}")))
        l.gate.confirm(check)
        l.store.save(l.initial)
        assertFailsWith<WalletFailure.NotAuthorized> { check.confirm(l.bridge, { NOW }, { l.elapsed }) { true } }
        assertEquals(1, l.associations)
        assertEquals(1, l.proofs)
    }

    @Test fun memberPurposeAndLocalProofAreNotInterchangeable() = runTest {
        val l = Lab()
        val siws = MemberSignIn.create(l.pair.address, l.other.address, MemberSignIn.API, NOW)
        assertFailsWith<WalletFailure.NotAuthorized> {
            l.bridge.authenticateStatement(siws, null, l.initial, { NOW }) { true }
        }
        val local = l.review()
        assertFailsWith<WalletFailure.NotAuthorized> {
            l.bridge.authenticateStatement(local, MemberPurpose.AgentReview, l.initial, { NOW }) { true }
        }
        assertEquals(0, l.associations)
    }

    @Test fun expiryUsesBothWallAndMonotonicClocksAndRejectsRollback() = runTest {
        for (step in 0..3) {
            val l = Lab()
            val check = l.review()
            when (step) {
                0 -> l.clock += 90_000
                1 -> l.clock--
                2 -> l.elapsed += 90_000
                else -> l.elapsed--
            }
            l.gate.confirm(check)
            assertNull(l.gate.receipt)
            assertNull(l.gate.review)
            assertTrue(l.gate.problem.orEmpty().contains("expired"))
            assertEquals(0, l.associations)
        }
    }

    @Test fun grantResetExpiryAndLockBetweenAwaitsStopBeforeRelease() = runTest {
        for (step in 0..7) {
            val l = Lab()
            val check = l.review()
            when (step) {
                0 -> l.store.clear()
                1 -> l.store.save(l.initial.copy(authToken = "changed"))
                2 -> l.onGrant = { throw WalletFailure.NotAuthorized() }
                3 -> l.renewed = WalletGrant("other", listOf(l.other.account(), l.pair.account()), null)
                4 -> l.renewed = WalletGrant("", listOf(l.pair.account()), null)
                5 -> l.onCaps = { l.current = false }
                6 -> l.onCaps = { l.elapsed += 90_000 }
                else -> l.onCaps = { l.store.clear() }
            }
            l.gate.confirm(check)
            assertEquals(0, l.proofs)
            assertTrue(l.associations <= 1)
            assertNull(l.gate.receipt)
            assertNotNull(l.gate.problem)
        }
    }

    @Test fun invalidWalletRepliesAndLostContextCannotMakeEvidence() = runTest {
        for (step in 0..5) {
            val l = Lab()
            l.reply = {
                when (step) {
                    0 -> throw WalletFailure.Declined()
                    1 -> l.other.sign(it.message.toByteArray())
                    2 -> l.pair.sign((it.message + " ").toByteArray())
                    3 -> ByteArray(63)
                    4 -> { l.clock += 90_000; l.pair.sign(it.message.toByteArray()) }
                    else -> { l.current = false; l.pair.sign(it.message.toByteArray()) }
                }
            }
            l.gate.confirm(l.review())
            assertNull(l.gate.receipt)
            assertNotNull(l.gate.problem)
            assertEquals(l.initial, l.store.load())
            assertEquals(1, l.proofs)
        }
    }

    @Test fun cancellingDuringCapabilitiesAndASecondTapCannotReleaseProof() = runTest {
        val l = Lab()
        val reached = CompletableDeferred<Unit>()
        val stop = CompletableDeferred<Unit>()
        l.onCaps = { reached.complete(Unit); stop.await() }
        val check = l.review()
        val active = launch { l.gate.confirm(check) }
        reached.await()
        l.gate.confirm(check)
        l.gate.clear()
        stop.complete(Unit)
        active.join()
        assertTrue(active.isCancelled)
        assertEquals(1, l.associations)
        assertEquals(0, l.proofs)
        assertNull(l.gate.receipt)
    }

    @Test fun deviceExportOmitsWalletAccountSignatureAndCredentials() = runTest {
        val l = Lab()
        val message = l.review()
        l.gate.confirm(message)
        val result = report(Eligibility.Ready, phone, l.gate.receipt, emptyMap(), false)
        for (s in listOf(l.pair.address, l.initial.authToken, "rotated", message.message,
            Base58.encode(l.pair.sign(message.message.toByteArray())))) assertFalse(result.contains(s))
        assertTrue(result.contains("Sign-only feature advertised"))
        assertTrue(result.contains("Signature fingerprint"))
        assertTrue(result.contains("Legacy approval · Not checked"))
        assertTrue(support(l.caps.copy(implicitSignOnly = true)).contains("implicitly"))
    }

    @Test fun publicTransactionReferencesAreStrictUniqueAndRequireDeliberateInclusion() {
        fun link(seed: Int) = "https://explorer.solana.com/tx/" + Base58.encode(WalletTestData.signature(seed))
        val url = link(1)
        assertTrue(publicTransaction(url))
        for (wrong in listOf(url.substringAfterLast('/'), url + "?token=hidden", " $url", url + "#id",
            url.replace("explorer.", "account@explorer."), url.replace(".com/", ".com.bad/"),
            url.replace("https:", "http:"), url.replace("/tx/", "/address/"))) assertFalse(publicTransaction(wrong))
        val first = assertNotNull(Observation.observed(Check.Approve, listOf(url), phone, emptyMap()))
        val saved = mapOf(Check.Approve to first)
        assertNull(Observation.observed(Check.Execute, listOf(url), phone, saved))
        assertNull(Observation.observed(Check.Batch, listOf(url, url), phone, emptyMap()))
        assertNull(Observation.observed(Check.Batch, listOf(url), phone, emptyMap()))
        assertNotNull(Observation.observed(Check.Batch, listOf(link(2), link(3)), phone, saved))
        assertNull(Observation.observed(Check.Push, emptyList(), phone, emptyMap()))
        assertNotNull(Observation.observed(Check.Push, emptyList(), phone.copy(push = Push.Enabled), emptyMap()))
        assertFalse(report(Eligibility.Ready, phone, null, saved, false).contains(url))
        assertTrue(report(Eligibility.Ready, phone, null, saved, true).contains(url))
    }
}
