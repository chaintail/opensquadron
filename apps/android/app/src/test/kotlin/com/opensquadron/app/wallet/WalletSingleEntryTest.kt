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
    fun releaseHasExactlyOnePrivateImplementation() {
        val subclasses = Release::class.sealedSubclasses
        assertEquals(1, subclasses.size, "Expected exactly one Release implementation, found $subclasses")
        val impl = subclasses.single()
        assertEquals("ClearedRelease", impl.simpleName)
        assertEquals(KVisibility.PRIVATE, impl.visibility)
    }

    @Test
    fun walletBridgeExposesOnlyOneSigningMethod() {
        val exposed = WalletBridge::class.declaredMemberFunctions
            .filter { it.visibility == KVisibility.PUBLIC || it.visibility == KVisibility.INTERNAL }

        val signingMethods = exposed.filter { fn ->
            val returnsSign = fn.returnType.classifier == SignOutcome::class
            val takesTxOrIntentOrBytes = fn.parameters.any { p ->
                p.type.classifier in setOf(PreparedTx::class, SignIntent::class, ByteArray::class, Release::class)
            }
            val namedSign = fn.name.contains("sign", ignoreCase = true) || fn.name.contains("send", ignoreCase = true)
            returnsSign || takesTxOrIntentOrBytes || namedSign
        }

        assertEquals(
            listOf("sign"),
            signingMethods.map { it.name },
            "WalletBridge must expose only sign(PreparedTx, SignIntent, SignRoute); found $signingMethods",
        )
        val signFn = signingMethods.single()
        val paramTypes = signFn.parameters.drop(1).map { it.type.classifier }
        assertEquals(listOf(PreparedTx::class, SignIntent::class, SignRoute::class), paramTypes)
        assertEquals(SignOutcome::class, signFn.returnType.classifier)
    }

    @Test
    fun noOtherAppFileReachesMobileWalletAdapterOrBypassesWalletBridge() {
        val sourceRoots = listOf(
            repoRoot.resolve("apps/android/app/src/main/kotlin"),
            repoRoot.resolve("apps/android/app/src/debug/kotlin"),
            repoRoot.resolve("tools/gates/a1/debug"),
        ).filter { it.isDirectory }

        val ktFiles = sourceRoots.flatMap { root ->
            root.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
        }
        assertTrue(ktFiles.isNotEmpty(), "Expected Kotlin sources under apps/android/app/src")
        assertTrue(ktFiles.any { it.name == "LocalSignIn.kt" }, "Expected the debug wallet check in the static scan")

        val violations = mutableListOf<String>()
        for (file in ktFiles) {
            val rel = file.relativeTo(repoRoot).invariantSeparatorsPath
            val name = file.name
            val text = file.readText()
            val stripped = stripComments(text)

            // 1. Only MwaWalletTransport.kt may import or touch com.solana.mobilewalletadapter.
            if (name != "MwaWalletTransport.kt") {
                val mwaPatterns = listOf(
                    "com.solana.mobilewalletadapter",
                    "LocalAssociationScenario",
                    "LocalAdapterOperations",
                    "MobileWalletAdapterClient",
                    "signAndSendTransactions(",
                )
                for (pattern in mwaPatterns) {
                    if (stripped.contains(pattern)) {
                        violations += "$rel references $pattern outside MwaWalletTransport.kt"
                    }
                }
            }

            // 2. Only WalletBridge.kt may implement Release or call WalletTransport.associate.
            if (name != "WalletBridge.kt") {
                if (Regex("\\b(?:class|object)\\b[^\\n{]*:[^\\n{]*\\bRelease\\b").containsMatchIn(stripped)) {
                    violations += "$rel implements Release outside WalletBridge.kt"
                }
                if (name != "WalletTransport.kt" && name != "MwaWalletTransport.kt" &&
                    Regex("\\.associate\\s*(<[^>]+>)?\\s*\\(").containsMatchIn(stripped)
                ) {
                    violations += "$rel calls WalletTransport.associate outside WalletBridge.kt"
                }
            }

            // 3. Only WalletBridge.kt, WalletTransport.kt and MwaWalletTransport.kt may call channel sign methods.
            if (name !in setOf("WalletBridge.kt", "WalletTransport.kt", "MwaWalletTransport.kt")) {
                if (Regex("\\bsignAndSend\\s*\\(").containsMatchIn(stripped) ||
                    Regex("\\bsignTransactions\\s*\\(").containsMatchIn(stripped)
                ) {
                    violations += "$rel invokes wallet signing method outside WalletBridge"
                }
            }
        }

        assertEquals(emptyList(), violations, "Signing-path bypasses found:\n${violations.joinToString("\n")}")
    }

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
