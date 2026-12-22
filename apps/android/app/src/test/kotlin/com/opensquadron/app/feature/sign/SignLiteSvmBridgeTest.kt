package com.opensquadron.app.feature.sign

import com.opensquadron.app.wallet.AppIdentity
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.MemoryAuthorizationStore
import com.opensquadron.app.wallet.Release
import com.opensquadron.app.wallet.TransactionWire
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletAccount
import com.opensquadron.app.wallet.WalletCapabilities
import com.opensquadron.app.wallet.WalletChannel
import com.opensquadron.app.wallet.WalletGrant
import com.opensquadron.app.wallet.WalletTarget
import com.opensquadron.app.wallet.WalletTransport
import java.net.HttpURLConnection
import java.net.URI
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Assume
import org.junit.Test

/**
 * JVM integration test driving Android's live signing stack ([SignFlowStateHolder.live],
 * [LiveSignChainGateway], [SolanaRpc], and Kotlin `chaincore` builders/decoders) against two
 * real loopback LiteSVM JSON-RPC endpoints serving Squads v4 (`apps/android/gradle/ci/litesvm-bridge.mjs`).
 *
 * Skips cleanly during plain offline `./gradlew test` when `OSQ_ANDROID_LITESVM_JSON` is unset;
 * fails closed if the variable is set to an invalid payload or unreachable endpoint.
 */
class SignLiteSvmBridgeTest {

    private data class BridgeConfig(
        val primaryUrl: String,
        val secondaryUrl: String,
        val multisig: String,
        val vault: String,
        val proposalIndex: String,
        val voter1Pubkey: String,
        val voter1SecretKeyBase64: String,
        val controlUrl: String,
    )

    private val httpTransport = HttpRpcTransport(connectTimeoutMs = 5_000, readTimeoutMs = 10_000)

    @Test
    fun cleanDualRpcApproveLandsOnRealSquadsV4LiteSvm(): Unit = runBlocking {
        val cfg = loadBridgeConfig()
        postControl(cfg.controlUrl, "/clear")

        val keypair = loadEd25519Keypair(cfg.voter1SecretKeyBase64, cfg.voter1Pubkey)
        val voterAccount = WalletAccount(keypair.publicKey, "LiteSVM Voter 1")
        val caps = WalletCapabilities(
            maxTransactionsPerRequest = 1,
            versions = setOf(TxVersion.Legacy, TxVersion.V0),
            signAndSend = true,
            signTransactions = true,
        )

        val walletAssociateCalls = AtomicInteger(0)
        val walletSignCalls = AtomicInteger(0)
        val sendTxCalls = AtomicInteger(0)
        val rpcTransport = bridgeRpcTransport(cfg, sendTxCalls)

        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                walletAssociateCalls.incrementAndGet()
                val channel = object : WalletChannel {
                    override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?) =
                        WalletGrant("tok-litesvm", listOf(voterAccount), null)

                    override suspend fun capabilities() = caps

                    override suspend fun signAndSend(release: Release): ByteArray =
                        error("Approve must use SignOnly (signTransactions), never signAndSend")

                    override suspend fun signTransactions(release: Release): ByteArray {
                        walletSignCalls.incrementAndGet()
                        return signTransaction(release.transaction(), keypair.privateKey, slot = 0)
                    }
                }
                return channel.block()
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val holder = SignFlowStateHolder.live(
                scope = scope,
                primaryRpcEndpoint = PRIMARY_LOGICAL_URL,
                verificationRpcEndpoint = SECONDARY_LOGICAL_URL,
                walletTransport = transport,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(
                        walletPackage = null,
                        account = voterAccount,
                        authToken = "tok-litesvm",
                        walletUriBase = null,
                        capabilities = caps,
                    ),
                ),
                pendingSubmissionStore = PendingSubmissionStore.inMemory(),
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
            )

            holder.approve(Address(cfg.multisig), U64(cfg.proposalIndex))
            val ready = withTimeout(15_000L) {
                holder.state.first {
                    it.phase is SignPhase.Ready ||
                        it.phase is SignPhase.Blocked ||
                        it.phase is SignPhase.Result ||
                        it.phase is SignPhase.Error
                }
            }
            assertIs<SignPhase.Ready>(ready.phase, "Expected Ready phase on clean dual-RPC read, got ${ready.phase}")
            assertTrue(ready.hold.enabled)
            val summary = assertNotNull(ready.proposal)
            assertTrue(summary.accountsMatch)
            assertEquals("Vault 0", summary.fromDisplay)
            assertTrue(summary.amountDisplay.orEmpty().contains("SOL"))

            holder.onHoldProgress(1.0f)
            val done = withTimeout(15_000L) {
                holder.state.first {
                    it.phase is SignPhase.Result ||
                        it.phase is SignPhase.Blocked ||
                        it.phase is SignPhase.Error
                }
            }
            val resultPhase = assertIs<SignPhase.Result>(done.phase, "Expected Result phase after approve, got ${done.phase}")
            val confirmed = assertIs<SignResultOutcome.Confirmed>(
                resultPhase.outcome,
                "Expected Confirmed approve outcome, got ${resultPhase.outcome}",
            )
            assertEquals("Approved", confirmed.resultWord)
            assertEquals(1, walletAssociateCalls.get())
            assertEquals(1, walletSignCalls.get())
            assertTrue(sendTxCalls.get() >= 1, "Expected signed transaction broadcast to LiteSVM")
            assertEquals(1, confirmed.proposalAfter?.approvedCount)

            // Verify directly from both live LiteSVM RPC endpoints that Squads v4 persisted voter1's approval.
            val rpc = SolanaRpc(PRIMARY_LOGICAL_URL, SECONDARY_LOGICAL_URL, rpcTransport)
            val proposalPda = SquadsPda.proposal(cfg.multisig, cfg.proposalIndex).pubkey
            val verified = rpc.readVerified(listOf(proposalPda))
            val accountObj = verified.getValue("accounts").jsonArray[0].jsonObject
            val owner = accountObj.getValue("owner").jsonPrimitive.content
            val dataB64 = accountObj.getValue("dataB64").jsonPrimitive.content
            val decodedProposal = assertIs<ProposalAccount>(
                SquadsAccounts.decode(owner, Base64.getDecoder().decode(dataB64), "Proposal"),
            )
            assertTrue(
                cfg.voter1Pubkey in decodedProposal.approved,
                "Expected voter1 ${cfg.voter1Pubkey} in on-chain Proposal.approved=${decodedProposal.approved}",
            )
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun tamperedSecondaryEndpointStopsClosedWithZeroWalletCallsOrBroadcasts(): Unit = runBlocking {
        val cfg = loadBridgeConfig()
        val keypair = loadEd25519Keypair(cfg.voter1SecretKeyBase64, cfg.voter1Pubkey)
        val voterAccount = WalletAccount(keypair.publicKey, "LiteSVM Voter 1")
        val caps = WalletCapabilities(
            maxTransactionsPerRequest = 1,
            versions = setOf(TxVersion.Legacy, TxVersion.V0),
            signAndSend = true,
            signTransactions = true,
        )

        val walletAssociateCalls = AtomicInteger(0)
        val walletSignCalls = AtomicInteger(0)
        val sendTxCalls = AtomicInteger(0)
        val rpcTransport = bridgeRpcTransport(cfg, sendTxCalls)

        val transport = object : WalletTransport {
            override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
                walletAssociateCalls.incrementAndGet()
                error("Wallet must never open when dual-RPC endpoints disagree")
            }
        }

        postControl(cfg.controlUrl, "/tamper")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            // 1. Direct SolanaRpc.readVerified fails closed with VerificationMismatchException.
            val rpc = SolanaRpc(PRIMARY_LOGICAL_URL, SECONDARY_LOGICAL_URL, rpcTransport)
            val mismatch = assertFailsWith<VerificationMismatchException> {
                rpc.readVerified(listOf(cfg.multisig))
            }
            assertEquals("false", mismatch.read.getValue("match").jsonPrimitive.content)

            // 2. Full SignFlowStateHolder.live stops with SignBlock.EndpointMismatch, locked hold,
            // zero wallet sessions, and zero broadcasts.
            val holder = SignFlowStateHolder.live(
                scope = scope,
                primaryRpcEndpoint = PRIMARY_LOGICAL_URL,
                verificationRpcEndpoint = SECONDARY_LOGICAL_URL,
                walletTransport = transport,
                authorizationStore = MemoryAuthorizationStore(
                    Authorization(
                        walletPackage = null,
                        account = voterAccount,
                        authToken = "tok-litesvm",
                        walletUriBase = null,
                        capabilities = caps,
                    ),
                ),
                pendingSubmissionStore = PendingSubmissionStore.inMemory(),
                rpcTransport = rpcTransport,
                confirmPollIntervalMs = 20L,
            )

            holder.approve(Address(cfg.multisig), U64(cfg.proposalIndex))
            val blocked = withTimeout(15_000L) {
                holder.state.first {
                    it.phase is SignPhase.Blocked ||
                        it.phase is SignPhase.Ready ||
                        it.phase is SignPhase.Result ||
                        it.phase is SignPhase.Error
                }
            }
            val blockedPhase = assertIs<SignPhase.Blocked>(
                blocked.phase,
                "Expected Blocked phase on tampered secondary endpoint, got ${blocked.phase}",
            )
            assertIs<SignBlock.EndpointMismatch>(blockedPhase.block)
            assertFalse(blocked.hold.enabled)
            assertEquals(HoldUiPhase.Locked, blocked.hold.phase)

            // Hold gestures remain inert on a hard Stop.
            holder.onHoldProgress(1.0f)
            assertEquals(0, walletAssociateCalls.get())
            assertEquals(0, walletSignCalls.get())
            assertEquals(0, sendTxCalls.get())
        } finally {
            scope.cancel()
            postControl(cfg.controlUrl, "/clear")
        }
    }

    private fun loadBridgeConfig(): BridgeConfig {
        val raw = System.getenv(ENV_BRIDGE_JSON)
        Assume.assumeTrue("$ENV_BRIDGE_JSON is unset; skipping live LiteSVM bridge test", !raw.isNullOrBlank())
        val obj = Json.parseToJsonElement(raw!!).jsonObject
        fun field(name: String): String =
            requireNotNull(obj[name]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }) {
                "Missing or blank field '$name' in $ENV_BRIDGE_JSON"
            }
        return BridgeConfig(
            primaryUrl = field("primaryUrl"),
            secondaryUrl = field("secondaryUrl"),
            multisig = field("multisig"),
            vault = field("vault"),
            proposalIndex = field("proposalIndex"),
            voter1Pubkey = field("voter1Pubkey"),
            voter1SecretKeyBase64 = field("voter1SecretKeyBase64"),
            controlUrl = field("controlUrl"),
        )
    }

    private fun bridgeRpcTransport(cfg: BridgeConfig, sendTxCalls: AtomicInteger): RpcTransport =
        RpcTransport { endpoint, body ->
            if (body.contains("\"sendTransaction\"")) {
                sendTxCalls.incrementAndGet()
            }
            val target = when (endpoint.host) {
                PRIMARY_LOGICAL_HOST -> URI(cfg.primaryUrl)
                SECONDARY_LOGICAL_HOST -> URI(cfg.secondaryUrl)
                else -> error("Unexpected logical RPC host: ${endpoint.host}")
            }
            httpTransport.post(target, body)
        }

    private fun postControl(controlUrl: String, path: String) {
        val connection = URI(controlUrl.trimEnd('/') + path).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 5_000
            connection.readTimeout = 5_000
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(0)
            connection.outputStream.use { }
            val status = connection.responseCode
            assertEquals(200, status, "Bridge control endpoint $path returned HTTP $status")
            connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
    }

    private data class LoadedEd25519Keypair(
        val privateKey: PrivateKey,
        val publicKey: ByteArray,
    )

    private fun loadEd25519Keypair(secretKeyBase64: String, expectedPubkeyBase58: String): LoadedEd25519Keypair {
        val raw = Base64.getDecoder().decode(secretKeyBase64)
        require(raw.size == 64) { "Expected 64-byte Solana Ed25519 keypair, got ${raw.size}" }
        val seed = raw.copyOfRange(0, 32)
        val publicKey = raw.copyOfRange(32, 64)
        assertEquals(expectedPubkeyBase58, Base58.encode(publicKey), "voter1Pubkey does not match secret keypair")
        val pkcs8 = ED25519_PKCS8_PREFIX + seed
        val privateKey = KeyFactory.getInstance("Ed25519").generatePrivate(PKCS8EncodedKeySpec(pkcs8))
        return LoadedEd25519Keypair(privateKey = privateKey, publicKey = publicKey)
    }

    private fun signTransaction(txBytes: ByteArray, privateKey: PrivateKey, slot: Int): ByteArray {
        val parsed = requireNotNull(TransactionWire.parse(txBytes)) { "Unparseable Solana wire transaction" }
        require(slot in parsed.signatures.indices) { "Signature slot $slot out of bounds" }
        val sig = Signature.getInstance("Ed25519").run {
            initSign(privateKey)
            update(parsed.message)
            sign()
        }
        val out = txBytes.copyOf()
        var pos = 0
        while ((out[pos].toInt() and 0x80) != 0) pos++
        val sigStart = pos + 1
        sig.copyInto(out, sigStart + slot * 64)
        return out
    }

    companion object {
        private const val ENV_BRIDGE_JSON = "OSQ_ANDROID_LITESVM_JSON"
        private const val PRIMARY_LOGICAL_HOST = "rpc.primary.example"
        private const val SECONDARY_LOGICAL_HOST = "rpc.secondary.test"
        private const val PRIMARY_LOGICAL_URL = "https://$PRIMARY_LOGICAL_HOST/rpc"
        private const val SECONDARY_LOGICAL_URL = "https://$SECONDARY_LOGICAL_HOST/rpc"

        // RFC 8410 Ed25519 PKCS#8 v1 DER prefix for a 32-byte raw private seed.
        private val ED25519_PKCS8_PREFIX = byteArrayOf(
            0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
            0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
        )
    }
}
