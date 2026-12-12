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
        assertFalse(realSeedVault.copy(packageName = "example.system").isSeedVaultWallet)
        assertFalse(realSeedVault.copy(preinstalled = false).isSeedVaultWallet)
        assertFalse(realSeedVault.copy(label = "Seed Vault Wallet™").isSeedVaultWallet)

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
                exported = true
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
        @Suppress("DEPRECATION")
        shadowPm.addResolveInfoForIntent(intent, resolveInfo("app.suspended", "Hidden", ApplicationInfo.FLAG_SUSPENDED))
        @Suppress("DEPRECATION")
        shadowPm.addResolveInfoForIntent(intent, resolveInfo("app.private", "Private", 0).apply {
            activityInfo.exported = false
        })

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

    @Test
    fun ed25519VerifiesRfc8032VectorsAndRejectsTamperedMalleatedOrLowOrderInputs() {
        fun hex(s: String): ByteArray = ByteArray(s.length / 2) { i -> s.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

        // RFC 8032 §7.1 TEST 1 (empty message)
        val pub1 = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        val sig1 = hex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
        assertTrue(Ed25519.verify(pub1, ByteArray(0), sig1))
        assertFalse(Ed25519.verify(pub1, byteArrayOf(0), sig1))
        assertFalse(Ed25519.verify(pub1, ByteArray(0), sig1.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }))
        assertFalse(Ed25519.verify(pub1, ByteArray(0), sig1.copyOf().also { it[63] = (it[63].toInt() xor 1).toByte() }))

        // RFC 8032 §7.1 TEST 2 (1-byte 0x72)
        val pub2 = hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
        val sig2 = hex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00")
        assertTrue(Ed25519.verify(pub2, byteArrayOf(0x72), sig2))
        assertFalse(Ed25519.verify(pub1, byteArrayOf(0x72), sig2))

        // RFC 8032 §7.1 TEST 3 (2-byte 0xaf82)
        val pub3 = hex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025")
        val sig3 = hex("6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a")
        assertTrue(Ed25519.verify(pub3, byteArrayOf(0xaf.toByte(), 0x82.toByte()), sig3))

        // Reject identity / low-order public key (0x01 || 0x00*31) and non-canonical S >= L.
        val identityPub = ByteArray(32).also { it[0] = 1 }
        val zeroRZeroS = ByteArray(64).also { it[0] = 1 }
        assertFalse(Ed25519.verify(identityPub, ByteArray(0), zeroRZeroS))
        val nonCanonicalS = sig1.copyOf().also { for (i in 32 until 64) it[i] = 0xff.toByte() }
        assertFalse(Ed25519.verify(pub1, ByteArray(0), nonCanonicalS))

        // Cross-check against JDK Ed25519 keypair.
        val pair = WalletTestData.keyPair(77)
        val msg = "OpenSquadron verified transaction message".toByteArray()
        val sig = pair.sign(msg)
        assertTrue(Ed25519.verify(pair.publicKey, msg, sig))
        assertFalse(Ed25519.verify(WalletTestData.keyPair(78).publicKey, msg, sig))
        assertFalse(Ed25519.verify(pair.publicKey, msg + byteArrayOf(1), sig))
    }
}
