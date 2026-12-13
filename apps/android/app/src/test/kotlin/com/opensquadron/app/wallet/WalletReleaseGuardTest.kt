package com.opensquadron.app.wallet

import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.SignAction
import org.junit.Test

class WalletReleaseGuardTest {
    private val signer = WalletTestData.keyPair(312)
    private val account = signer.account()
    private val bytes = WalletTestData.buildWireTx(account.publicKey)
    private val prepared = WalletTestData.preparedTx(bytes, account)
    private val intent = WalletTestData.signIntent()
    private val caps = WalletCapabilities(10, setOf(TxVersion.Legacy, TxVersion.V0), true, true)
    private var offered = caps
    private val store = MemoryAuthorizationStore(Authorization(null, account, "old", null, caps))
    private val events = mutableListOf<String>()
    private val entered = CompletableDeferred<Unit>()
    private val proceed = CompletableDeferred<Unit>()

    private val transport = object : WalletTransport {
        override suspend fun <T> associate(target: WalletTarget, block: suspend WalletChannel.() -> T): T {
            val channel = object : WalletChannel {
                override suspend fun authorize(identity: AppIdentity, chain: String, authToken: String?): WalletGrant {
                    events += "authorize"
                    entered.complete(Unit)
                    proceed.await()
                    return WalletGrant("renewed", listOf(account), null)
                }
                override suspend fun capabilities() = offered.also { events += "capabilities" }
                override suspend fun signAndSend(release: Release): ByteArray {
                    events += "wallet-send"
                    assertContentEquals(bytes, release.transaction())
                    return signer.signTxMessage(release.transaction())
                }
                override suspend fun signTransactions(release: Release): ByteArray {
                    events += "sign"
                    assertContentEquals(bytes, release.transaction())
                    return signer.signTransaction(bytes)
                }
            }
            return channel.block()
        }
    }

    private suspend fun request(guard: suspend () -> Boolean) = WalletBridge(
        transport, TransactionVerifier { _, _, _ -> events += "verify"; VerifierVerdict.Pass(bytes) },
        store, beforeRelease = { tx, declaration ->
            events += "guard"
            assertEquals(prepared, tx)
            assertEquals(intent, declaration)
            guard()
        },
    ).sign(prepared, intent, SignRoute.SignOnly)

    private suspend fun preferSignOnly(record: () -> Boolean): SignOutcome {
        val rejection = WalletTestData.signIntent(action = SignAction.V_reject)
        val guard = WalletSendGuard { tx, declaration ->
            assertTrue(tx === prepared && declaration === rejection)
            events += "record"
            record()
        }
        val bridge = WalletBridge(
            transport, TransactionVerifier { _, _, _ -> events += "verify"; VerifierVerdict.Pass(bytes) },
            store, beforeRelease = { _, _ -> events += "guard"; true },
        )
        return withContext(guard) { bridge.sign(prepared, rejection, SignRoute.PreferSignOnly) }
    }

    @Test fun renewedCapabilitiesRequiringWalletSendReserveTheExactHandoffBeforeRelease() = runTest {
        val call = async { preferSignOnly { true } }
        entered.await()
        offered = caps.copy(signTransactions = false)
        proceed.complete(Unit)
        assertIs<SignOutcome.Sent>(call.await())
        assertEquals(listOf("verify", "authorize", "capabilities", "guard", "record", "wallet-send"), events)
    }

    @Test fun signOnlyNeverReservesAWalletSend() = runTest {
        proceed.complete(Unit)
        assertIs<SignOutcome.Signed>(preferSignOnly { error("Unexpected wallet-send reservation") })
        assertEquals(listOf("verify", "authorize", "capabilities", "guard", "sign"), events)
    }

    @Test fun failedReservationOrLostAuthorizationPreventsReleaseWithoutAFallback() = runTest {
        offered = caps.copy(signTransactions = false)
        proceed.complete(Unit)
        assertEquals("sendStateUnavailable", assertIs<SignOutcome.Refused>(preferSignOnly { false }).code)
        assertEquals("sendStateUnavailable", assertIs<SignOutcome.Refused>(preferSignOnly { error("storage unavailable") }).code)
        assertIs<SignOutcome.NotAuthorized>(preferSignOnly { store.clear(); true })
        assertEquals(3, events.count { it == "record" })
        assertTrue("wallet-send" !in events && "sign" !in events)
    }

    @Test fun delayedReauthorizationCannotOutliveReview() = runTest {
        var active = true
        val call = async { request { active } }
        entered.await()
        active = false
        proceed.complete(Unit)
        assertIs<SignOutcome.Refused>(call.await())
        assertEquals(listOf("verify", "authorize", "capabilities", "guard"), events)
    }

    @Test fun delayedReauthorizationCannotResurrectDisconnectedAccount() = runTest {
        val call = async { request { true } }
        entered.await()
        store.clear()
        proceed.complete(Unit)
        assertIs<SignOutcome.NotAuthorized>(call.await())
        assertNull(store.load())
        assertEquals(listOf("verify", "authorize", "capabilities"), events)
    }

    @Test fun verifierFailureAndDisconnectWithinTheGuardAreClosed() = runTest {
        proceed.complete(Unit)
        assertIs<SignOutcome.Refused>(request { error("verification failed") })
        assertIs<SignOutcome.NotAuthorized>(request { store.clear(); true })
        assertEquals(0, events.count { it == "sign" })
    }

    @Test fun onlyACompletedRecheckCanReleaseTheVerifiedBytes() = runTest {
        proceed.complete(Unit)
        assertIs<SignOutcome.Signed>(request { true })
        assertEquals(listOf("verify", "authorize", "capabilities", "guard", "sign"), events)
    }

    @Test fun cancelledCallerCannotReleaseEvenWhenItsFinalGuardReturnsTrue() = runTest {
        proceed.complete(Unit)
        val stopped = async {
            request {
                currentCoroutineContext()[Job]!!.cancel()
                true
            }
        }
        stopped.join()
        assertTrue(stopped.isCancelled)
        assertEquals(listOf("verify", "authorize", "capabilities", "guard"), events)
    }
}
