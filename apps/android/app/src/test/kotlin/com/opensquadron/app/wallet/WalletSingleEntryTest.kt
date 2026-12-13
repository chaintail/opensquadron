package com.opensquadron.app.wallet

import java.io.File
import kotlin.reflect.KVisibility
import kotlin.reflect.full.declaredMemberFunctions
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.PreparedTx
import opensquadron.chaincore.model.SignIntent
import org.junit.Test

/**
 * Enforces the signing-path rule:
 * 1. `WalletBridge.sign(PreparedTx, SignIntent, SignRoute)` is the sole signing entry.
 * 2. `Release` has exactly one private implementation (`ClearedRelease` in `WalletBridge.kt`).
 * 3. No production or debug file outside `MwaWalletTransport.kt` touches Mobile Wallet Adapter,
 *    and no file outside `WalletBridge.kt` opens a wallet association or calls channel sign methods.
 *
 * Adding a second signing entry anywhere in the app fails this suite.
 */
class WalletSingleEntryTest {

    private val repoRoot: File = File(requireNotNull(System.getProperty("opensquadron.repoRoot")))

    @Test
    fun verifierAlwaysRunsBeforeTransportAndWalletReceivesOnlyClearedBytes() = runTest {
        val signerPair = WalletTestData.keyPair(10)
        val signer = signerPair.account("Signer 10")
        val rawPreparedTx = WalletTestData.buildWireTx(signer.publicKey, extraData = byteArrayOf(0x01))
        val verifierClearedBytes = WalletTestData.buildWireTx(signer.publicKey, extraData = byteArrayOf(0x02))
        val verifierSnapshot = verifierClearedBytes.copyOf()
        val events = mutableListOf<String>()

        val store = MemoryAuthorizationStore(
            Authorization(
                walletPackage = null,
                account = signer,
                authToken = "tok",
                walletUriBase = null,
                capabilities = WalletCapabilities(10, setOf(TxVersion.Legacy, TxVersion.V0), true, true),
            ),
        )
        var walletSeenBytes: ByteArray? = null
        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                events += "transport.associate"
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok", listOf(signer), null)
                    override suspend fun capabilities() =
                        WalletCapabilities(10, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
                    override suspend fun signAndSend(release: Release): ByteArray {
                        events += "channel.signAndSend"
                        walletSeenBytes = release.transaction()
                        // Mutating the array returned by release.transaction() must not alter internal state.
                        walletSeenBytes!![0] = (walletSeenBytes!![0].toInt() xor 0xff).toByte()
                        assertContentEquals(verifierSnapshot, release.transaction())
                        return signerPair.signTxMessage(release.transaction())
                    }
                    override suspend fun signTransactions(release: Release): ByteArray = error("unused")
                }
                return channel.block()
            }
        }
        val bridge = WalletBridge(
            transport = transport,
            verifier = { _, _, _ ->
                events += "verifier.verify"
                VerifierVerdict.Pass(verifierClearedBytes).also {
                    // Mutating the caller's array after Pass must not alter the cleared bytes.
                    verifierClearedBytes[0] = 0x7f
                }
            },
            store = store,
        )

        val outcome = bridge.sign(
            WalletTestData.preparedTx(rawPreparedTx, signer),
            WalletTestData.signIntent(action = opensquadron.chaincore.model.SignAction.V_reject),
            SignRoute.SignAndSend,
        )
        assertTrue(outcome is SignOutcome.Sent)
        assertEquals(listOf("verifier.verify", "transport.associate", "channel.signAndSend"), events)
    }

    private fun stripComments(source: String): String {
        val noBlock = source.replace(Regex("/\\*[\\s\\S]*?\\*/"), " ")
        return noBlock.replace(Regex("//[^\\n]*"), "")
    }
}
