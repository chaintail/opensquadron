package com.opensquadron.app.wallet

import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.pm.ResolveInfo
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class WalletSupportTest {

    @Test
    fun preferencesStoreRoundTripsClearsAndRejectsCorruptData() {
        val context = RuntimeEnvironment.getApplication()
        val store = PreferencesAuthorizationStore(context)
        assertNull(store.load())

        val signer = WalletTestData.account(5, "Treasury Key")
        val saved = Authorization(
            walletPackage = "com.solanamobile.seedvault",
            account = signer,
            authToken = "auth-tok-1",
            walletUriBase = "https://seedvault.example/mwa",
            capabilities = WalletCapabilities(
                maxTransactionsPerRequest = 4,
                versions = setOf(TxVersion.Legacy, TxVersion.V0),
                signAndSend = true,
                signTransactions = true,
            ),
        )
        store.save(saved)
        assertEquals(saved, store.load())

        store.clear()
        assertNull(store.load())

        // Corrupt account key length fails closed to null.
        val prefs = context.getSharedPreferences("com.opensquadron.app.wallet", Context.MODE_PRIVATE)
        prefs.edit().putString("account", "AAAA").putString("token", "t").commit()
        assertNull(store.load())
    }

    @Test
    fun walletPickerOrdersSeedVaultFirstAndIgnoresUserInstalledLookalike() {
        val fakeSeedVault = WalletApp("com.evil.fake", "Seed Vault Wallet", preinstalled = false)
        val realSeedVault = WalletApp("com.solanamobile.wallet", "Seed Vault Wallet", preinstalled = true)
        val otherSystem = WalletApp("com.oem.wallet", "OEM Wallet", preinstalled = true)
        val phantom = WalletApp("app.phantom", "Phantom", preinstalled = false)
        val solflare = WalletApp("com.solflare.mobile", "Solflare", preinstalled = false)

        assertFalse(fakeSeedVault.isSeedVaultWallet)
        assertTrue(realSeedVault.isSeedVaultWallet)

        val ordered = WalletPicker.order(listOf(solflare, fakeSeedVault, otherSystem, phantom, realSeedVault))
        assertEquals(
            listOf(realSeedVault, otherSystem, phantom, fakeSeedVault, solflare),
            ordered,
        )
    }

    @Test
    fun walletPickerInstalledQueriesPackageManagerAndDeduplicates() {
        val app = RuntimeEnvironment.getApplication()
        val pm = app.packageManager
        val shadowPm = shadowOf(pm)

        fun resolveInfo(pkg: String, label: String, flags: Int): ResolveInfo {
            val appInfo = ApplicationInfo().apply {
                packageName = pkg
                nonLocalizedLabel = label
                this.flags = flags
            }
            val actInfo = ActivityInfo().apply {
                packageName = pkg
                name = "$pkg.AssociateActivity"
                applicationInfo = appInfo
                nonLocalizedLabel = label
            }
            return ResolveInfo().apply {
                activityInfo = actInfo
                nonLocalizedLabel = label
            }
        }

        val intent = WalletPicker.associationIntent()
        val seedVaultInfo = resolveInfo("com.solanamobile.wallet", "Seed Vault Wallet", ApplicationInfo.FLAG_SYSTEM)
        val phantomInfo1 = resolveInfo("app.phantom", "Phantom", 0)
        val phantomInfo2 = resolveInfo("app.phantom", "Phantom Duplicate", 0)
        @Suppress("DEPRECATION")
        shadowPm.addResolveInfoForIntent(intent, phantomInfo1)
        @Suppress("DEPRECATION")
        shadowPm.addResolveInfoForIntent(intent, phantomInfo2)
        @Suppress("DEPRECATION")
        shadowPm.addResolveInfoForIntent(intent, seedVaultInfo)

        val found = WalletPicker.installed(pm)
        assertEquals(listOf("com.solanamobile.wallet", "app.phantom"), found.map { it.packageName })
        assertTrue(found[0].isSeedVaultWallet)
        assertFalse(found[1].preinstalled)
    }

    @Test
    fun transactionWireParsesLegacyAndV0AndRejectsMalformed() {
        val key = WalletTestData.key(4)
        val legacy = WalletTestData.buildWireTx(key, TxVersion.Legacy)
        val parsedLegacy = TransactionWire.parse(legacy)
        assertNotNull(parsedLegacy)
        assertEquals(TxVersion.Legacy, parsedLegacy.version)
        assertEquals(1, parsedLegacy.signatures.size)
        assertContentEquals(key, parsedLegacy.feePayer)

        val v0 = WalletTestData.buildWireTx(key, TxVersion.V0, listOf(WalletTestData.zeroSignature(), WalletTestData.signature(2)))
        val parsedV0 = TransactionWire.parse(v0)
        assertNotNull(parsedV0)
        assertEquals(TxVersion.V0, parsedV0.version)
        assertEquals(2, parsedV0.signatures.size)
        assertContentEquals(key, parsedV0.feePayer)

        // Unsupported version prefix (0x81 = v1).
        val badVersion = v0.copyOf()
        badVersion[1 + 2 * 64] = 0x81.toByte()
        assertNull(TransactionWire.parse(badVersion))

        // Zero signatures or empty payload.
        assertNull(TransactionWire.parse(byteArrayOf()))
        assertNull(TransactionWire.parse(byteArrayOf(0, 1, 2, 3)))

        // Mismatched requiredSignatures header vs signature vector length.
        val mismatch = legacy.copyOf()
        mismatch[1 + 64] = 2
        assertNull(TransactionWire.parse(mismatch))
    }

    @Test
    fun base58EncodesSolanaVectorsIncludingLeadingZeros() {
        // 32 zero bytes -> System Program address ("1" repeated 32 times).
        assertEquals("1".repeat(32), Base58.encode(ByteArray(32)))
        assertEquals("", Base58.encode(ByteArray(0)))
        // Known ASCII vector: "Hello World!" -> "2NEpo7TZRRrLZSi2U"
        assertEquals("2NEpo7TZRRrLZSi2U", Base58.encode("Hello World!".toByteArray(Charsets.US_ASCII)))
    }
}
