package com.opensquadron.app.push

import com.opensquadron.app.wallet.MemberAlertSignIn
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import opensquadron.chaincore.model.PushType
import org.junit.Test

class MemberAlertWireTest {
    @Test fun everyEventWithOptionalU64RendersTheSamePrivateText() {
        val rig = AlertRig()
        for (event in PushType.entries) for (index in listOf(null, "0", "18446744073709551615")) {
            val data = rig.payload(index) + ("type" to event.wireName())
            val message = assertNotNull(PushMessage.fromData("id", data))
            assertEquals(event, message.type)
            assertEquals(index, message.index?.value)
            assertEquals("OpenSquadron", message.title)
            assertEquals("Open the app to review an update.", message.body)
        }
    }

    @Test fun malformedValuesAndProviderCopyNeverReachTheTray() {
        val rig = AlertRig()
        for (index in listOf("", " ", "01", "+7", "-1", "3.5", "18446744073709551616", "0".repeat(50))) {
            assertNull(PushMessage.fromData(null, rig.payload(index)))
        }
        for (extra in listOf("url", "title", "body", "action", "multisig", "type")) {
            assertNull(PushMessage.fromData(null, rig.payload() + (extra to "bad")))
        }
        assertNull(PushMessage.fromData(null, rig.payload(), "wallet", "claim funds"))
    }

    @Test fun originsMustMatchBothTrustedHostsExactly() {
        val host = "app.opensquadron.com"
        assertTrue(trustedAlertBuild(MemberAlertSignIn.API, host))
        for (url in listOf("", "http://api.opensquadron.com", "https://api.opensquadron.com@invalid.test",
            "https://api.opensquadron.com/path", "https://api.opensquadron.com.invalid.test")) {
            assertFalse(trustedAlertBuild(url, host))
        }
        assertFalse(trustedAlertBuild(MemberAlertSignIn.API, "$host.invalid.test"))
    }

    @Test fun transportUsesSessionThenExactFirebaseBodyAndRecoversLostDelete() = runTest {
        val rig = AlertRig()
        val review = rig.alerts.review(rig.scope, rig.choices)
        val credential = "x".repeat(43)
        val id = "12345678-1234-4321-bbbb-123456789012"
        val calls = mutableListOf<Triple<String, String?, JsonObject?>>()
        val endpoint = HttpDeviceEndpoint(AlertHttp { path, bearer, body ->
            calls.add(Triple(path, bearer, body))
            when (path) {
                "session" -> 200 to """{"address":"${rig.owner.value}","token":"$credential","expiresAt":${review.proof.expiresAt}}"""
                "devices" -> 201 to """{"id":"$id"}"""
                "devices/$id" -> 404 to "{}"
                "devices/revoke" -> 204 to ""
                else -> error("Unexpected route")
            }
        }, now = { rig.now })
        val session = endpoint.session(rig.scope, review.proof, "proof")
        assertEquals(id, endpoint.register(session, rig.token, rig.choices))
        endpoint.remove(session, digest(rig.token), id)
        assertEquals(listOf("session", "devices", "devices/$id", "devices/revoke"), calls.map { it.first })
        assertNull(calls.first().second)
        assertTrue(calls.drop(1).all { it.second == credential })
        assertEquals(JsonPrimitive(review.proof.message), calls.first().third?.get("message"))
        val body = assertNotNull(calls[1].third)
        assertEquals(setOf("multisig", "channel", "target", "events"), body.keys)
        assertEquals(JsonPrimitive("fcm"), body["channel"])
        assertEquals(JsonPrimitive(rig.token), body["target"])
        assertEquals(JsonPrimitive("proposal.new"), body.getValue("events").jsonArray.single())
        assertNull(calls[2].third)
        val recovery = assertNotNull(calls.last().third)
        assertEquals(setOf("multisig", "channel", "targetSha256"), recovery.keys)
        assertEquals(JsonPrimitive(digest(rig.token)), recovery["targetSha256"])
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", digest("abc"))
        assertFalse(session.toString().contains(credential))
    }

    @Test fun mismatchedExpiredAndRedirectedSessionsCannotManageDevices() = runTest {
        val rig = AlertRig()
        val proof = rig.alerts.review(rig.scope, rig.choices).proof
        val credential = "x".repeat(43)
        for ((who, expiry) in listOf(rig.multisig.value to proof.expiresAt,
            rig.owner.value to rig.now, rig.owner.value to proof.expiresAt + 1)) {
            val api = HttpDeviceEndpoint(AlertHttp { _, _, _ ->
                200 to """{"address":"$who","token":"$credential","expiresAt":$expiry}"""
            }, now = { rig.now })
            assertFailsWith<IllegalArgumentException> { api.session(rig.scope, proof, "sig") }
        }
        var calls = 0
        val api = HttpDeviceEndpoint(AlertHttp { _, _, _ -> calls++; 307 to "{}" }, now = { rig.now })
        assertFailsWith<AlertException> { api.session(rig.scope, proof, "sig") }
        val session = PushSession(rig.scope, credential, rig.now)
        assertFailsWith<AlertException> { api.register(session, rig.token, rig.choices) }
        assertFailsWith<IllegalArgumentException> { api.remove(session, digest(rig.token), "../session") }
        assertEquals(1, calls)
    }
}
