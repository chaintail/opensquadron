package com.opensquadron.app.push

import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.wallet.MemberAlertSignIn
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PushType
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

internal class AlertRig : AlertJournal, DeviceEndpoint {
    val owner = Address(Base58.encode(ByteArray(32) { 17 }))
    val multisig = Address(Base58.encode(ByteArray(32) { 42 }))
    val scope = AlertScope(owner, multisig, EndpointPair.Default)
    val event = PushType.V_proposal_new
    val choices = setOf(event)
    var current: AlertScope? = scope
    var trusted = true
    var allowed = true
    var project: String? = digest("first project")
    var member = true
    var now = System.currentTimeMillis()
    var requests = 0
    var reads = 0
    var registrations = 0
    var token = "synthetic-device"
    var offline = false
    var lostResponse = false
    var denied = false
    var failStorage = false
    var signing: () -> Unit = {}
    var verifying: (String?) -> Unit = {}
    var registering: () -> Unit = {}
    var removed = mutableListOf<Pair<String, String?>>()
    private val records = mutableMapOf<AlertScope, AlertRegistration>()
    override fun read(scope: AlertScope) = records[scope] ?: AlertRegistration()
    override fun write(scope: AlertScope, value: AlertRegistration) {
        check(!failStorage)
        records[scope] = value
    }
    override suspend fun session(scope: AlertScope, proof: MemberAlertSignIn, signature: String): PushSession {
        assertEquals("wallet-proof", signature)
        assertEquals(scope.member.value, proof.member)
        return PushSession(scope, "a".repeat(43), proof.expiresAt)
    }
    override suspend fun register(session: PushSession, target: String, events: Set<PushType>): String {
        registrations++
        assertTrue(read(session.scope).targets.containsKey(digest(target)))
        registering()
        if (denied) throw AlertException(AlertFailure.Expired)
        check(!lostResponse)
        return "10000000-1111-4111-8111-111111111111"
    }
    override suspend fun remove(session: PushSession, digest: String, id: String?) {
        check(!offline)
        removed.add(digest to id)
    }
    fun registrar() = PushRegistrar(
        active = { current }, trusted = { trusted }, project = { project }, allowed = { allowed },
        journal = this, token = PushTokenSource { reads++; token },
        signer = AlertSigner { _, valid ->
            requests++
            check(valid())
            signing()
            "wallet-proof"
        },
        verifier = AlertVerifier { expected, requireMember, index ->
            check(current == expected && (!requireMember || member))
            verifying(index)
        },
        api = this, now = { now },
    )
    val alerts = registrar()
    suspend fun enable() {
        alerts.resume()
        alerts.confirm(alerts.review(scope, choices))
    }
    fun payload(index: String? = null) = buildMap {
        put("type", event.wireName())
        put("multisig", multisig.value)
        if (index != null) put("index", index)
    }
    fun tap(index: String? = null) = MemberTap(owner, requireNotNull(PushMessage.fromData("event", payload(index))))
}

class MemberAlertWorkflowTest {
    @Test fun noConsentNoPermissionNoServerAndNoWalletMeanNoToken() = runTest {
        val rig = AlertRig()
        rig.alerts.resume()
        assertNull(rig.alerts.recipient())
        rig.allowed = false
        rig.enable()
        assertEquals(AlertFailure.Permission, rig.alerts.state.value.problem)
        rig.current = null
        rig.alerts.resume()
        rig.trusted = false
        rig.current = rig.scope
        rig.alerts.resume()
        assertEquals(0, rig.reads)
        assertEquals(0, rig.requests)
    }

    @Test fun disabledEventsMembersAndInactiveSquadronsAreRejected() = runTest {
        val rig = AlertRig()
        rig.enable()
        assertEquals(1, rig.requests)
        assertTrue(rig.alerts.state.value.confirmed)
        assertEquals(rig.choices, assertNotNull(rig.alerts.recipient()).events)
        val message = rig.tap().message
        val other = message.copy(payload = message.payload.copy(type = PushType.V_audit_verdict))
        assertNull(rig.alerts.destination(MemberTap(rig.owner, other)))
        assertNull(rig.alerts.destination(MemberTap(rig.multisig, message)))
        rig.current = rig.scope.copy(multisig = rig.owner)
        assertNull(rig.alerts.recipient())
        rig.current = rig.scope.copy(member = rig.multisig)
        assertNull(rig.alerts.recipient())
        rig.current = null
        assertNull(rig.alerts.recipient())
    }

    @Test fun destinationNeedsFreshMembershipExactIndexAndUnchangedEndpoints() = runTest {
        val rig = AlertRig()
        rig.enable()
        val index = ULong.MAX_VALUE.toString()
        var checked: String? = null
        rig.verifying = { checked = it }
        assertIs<AppLink.Proposal>(rig.alerts.destination(rig.tap(index)))
        assertEquals(index, checked)
        assertIs<AppLink.Squadron>(rig.alerts.destination(rig.tap()))
        rig.member = false
        assertNull(rig.alerts.destination(rig.tap(index)))
        rig.member = true
        rig.verifying = { rig.current = rig.scope.copy(endpoints = EndpointPair.Default.copy(primary = "https://rpc.invalid")) }
        assertNull(rig.alerts.destination(rig.tap(index)))
    }

    @Test fun changedContextDuringWalletOrWriteStopsTheOperation() = runTest {
        val stale = AlertRig()
        stale.signing = { stale.current = null }
        stale.enable()
        assertEquals(0, stale.registrations)
        assertEquals(0, stale.reads)
        val writing = AlertRig()
        writing.registering = { writing.current = null }
        writing.enable()
        assertNull(writing.read(writing.scope).targets.values.single().id)
        assertFalse(writing.alerts.state.value.confirmed)
        assertNull(writing.alerts.recipient())
    }

    @Test fun failureToJournalStopsBeforeSendingTheTarget() = runTest {
        val rig = AlertRig()
        rig.failStorage = true
        rig.enable()
        assertEquals(AlertFailure.Local, rig.alerts.state.value.problem)
        assertEquals(0, rig.registrations)
    }

    @Test fun rotationInstallsTheNewTargetThenRemovesOldById() = runTest {
        val rig = AlertRig()
        rig.enable()
        val oldHash = digest(rig.token)
        rig.token = "replacement"
        rig.alerts.tokenChanged(rig.token)
        rig.alerts.resume()
        assertEquals(1, rig.requests)
        assertEquals(2, rig.registrations)
        assertEquals(oldHash, rig.removed.single().first)
        assertNotNull(rig.removed.single().second)
        assertTrue(rig.alerts.state.value.confirmed)
        assertEquals(setOf(digest(rig.token)), rig.read(rig.scope).targets.keys)
    }

    @Test fun lostRegistrationAndRotatedTokenCanBeRemovedAfterOffboardingAndRestart() = runTest {
        val rig = AlertRig()
        rig.lostResponse = true
        rig.enable()
        assertEquals(AlertFailure.Network, rig.alerts.state.value.problem)
        val hash = digest(rig.token)
        rig.token = "replacement"
        rig.member = false
        rig.allowed = false
        rig.project = null
        val cold = rig.registrar()
        cold.resume()
        cold.stop(rig.scope)
        assertTrue(cold.state.value.registration.removing)
        assertNull(cold.recipient())
        cold.confirm(cold.review(rig.scope, emptySet()))
        assertEquals(hash to null, rig.removed.single())
        assertTrue(cold.state.value.registration.targets.isEmpty())
        assertEquals(1, rig.reads)
    }

    @Test fun offlineStopSuppressesIncomingEventsAndResumesWithoutSigningAgain() = runTest {
        val rig = AlertRig()
        rig.enable()
        rig.offline = true
        rig.alerts.stop(rig.scope)
        assertTrue(rig.read(rig.scope).removing)
        assertNull(rig.alerts.recipient())
        assertNull(rig.alerts.destination(rig.tap()))
        rig.offline = false
        rig.alerts.resume()
        assertTrue(rig.read(rig.scope).targets.isEmpty())
        assertEquals(1, rig.requests)
    }

    @Test fun expiredUnauthorizedAndChangedProjectCannotSilentlyEnroll() = runTest {
        val rig = AlertRig()
        rig.enable()
        rig.denied = true
        rig.token = "next"
        rig.alerts.resume()
        assertEquals(2, rig.registrations)
        rig.denied = false
        rig.alerts.resume()
        assertEquals(2, rig.registrations)
        assertEquals(AlertFailure.Expired, rig.alerts.state.value.problem)
        rig.project = digest("another project")
        val previouslyRead = rig.reads
        rig.alerts.resume()
        assertEquals(previouslyRead, rig.reads)
        assertNull(rig.alerts.recipient())
        rig.enable()
        rig.now += 600_001
        rig.token = "third"
        rig.alerts.resume()
        assertEquals(AlertFailure.Expired, rig.alerts.state.value.problem)
        assertEquals(3, rig.registrations)
        assertEquals(2, rig.requests)
    }
}
