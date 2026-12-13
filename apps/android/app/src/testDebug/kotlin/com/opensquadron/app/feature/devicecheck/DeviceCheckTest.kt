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

}
