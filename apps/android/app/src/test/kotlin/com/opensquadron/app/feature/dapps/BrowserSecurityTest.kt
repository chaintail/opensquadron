package com.opensquadron.app.feature.dapps

import androidx.webkit.WebViewFeature
import java.net.InetAddress
import kotlin.test.*
import org.junit.Test

class BrowserSecurityTest {
    private val f = BrowserFixtures

    @Test fun canonicalHttpsOriginOnly() {
        val site = assertNotNull(BrowserAddress.parse("  JuP.ag:443/a?b=1#here  ", typed = true))
        assertEquals("https://jup.ag/a?b=1#here", site.url)
        assertEquals("https://jup.ag", site.origin)
        assertEquals(listOf("jup.ag", "www.orca.so", "kamino.com"),
            siteShortcuts.map { assertNotNull(BrowserAddress.parse(it.second)).host })
        assertNull(BrowserAddress.parse("jup.ag"))
        listOf(
            "", "file:///sdcard", "content://a.b/c", "intent://a.b", "data:text/html,Hi", "http://jup.ag",
            "javascript:alert(1)", "//jup.ag", "https://jup.ag:444", "https://jup.ag:", "https://a..com",
            "https://jup.ag.", "https://jup.ag@abc.xyz", "https://jup.ag\\@abc.xyz",
            "https://jup.ag\n", "https://ju\tp.ag", "https://jup.ag/\u202e", "https://jup.ag/a b",
            "https://%6aup.ag", "https://jup.ag%2fother.org", "https://xn--ab.com", "https://juр.ag",
            "https://127.0.0.1", "https://0177.0.0.1", "https://2130706433", "https://[::1]",
            "https://a.local", "https://a.internal", "https://a.onion", "https://localhost",
            "https://jup.ag/" + "a".repeat(2048),
        ).forEach { assertNull(BrowserAddress.parse(it, typed = true), it) }
    }

    @Test fun dnsPolicyRejectsPrivateOrMixedAnswersAndCrossOriginDocuments() {
        fun ip(vararg octets: Int) = InetAddress.getByAddress(octets.map { it.toByte() }.toByteArray())
        val internet = ip(1, 1, 1, 1)
        val other = "https://cdn.jup.ag/js"
        assertTrue(acceptsResource(f.site.url, true, f.site) { listOf(internet) })
        assertTrue(acceptsResource(other, false, f.site) { listOf(internet) })
        assertFalse(acceptsResource(other, true, f.site) { listOf(internet) })
        assertFalse(acceptsResource(f.site.url, true, f.site) { emptyList() })
        assertFalse(acceptsResource(f.site.url, true, f.site) { error("No DNS") })
        listOf(
            ip(0, 0, 0, 0), ip(127, 0, 0, 1), ip(169, 254, 4, 1), ip(192, 168, 1, 1), ip(10, 1, 0, 1),
            ip(172, 31, 0, 1), ip(100, 64, 0, 1), ip(198, 19, 1, 1), ip(224, 1, 0, 1),
            InetAddress.getByAddress(ByteArray(16).also { it[0] = 0xfc.toByte() }),
            InetAddress.getByAddress(ByteArray(16).also { it[15] = 1 }),
        ).forEach { private ->
            assertFalse(acceptsResource(other, false, f.site) { listOf(internet, private) })
        }
    }

    @Test fun everyWebViewCapabilityIsMandatory() {
        assertTrue(browserSupported { true })
        listOf(WebViewFeature.WEB_MESSAGE_LISTENER, WebViewFeature.DOCUMENT_START_SCRIPT, WebViewFeature.MULTI_PROFILE)
            .forEach { missing -> assertFalse(browserSupported { it != missing }) }
    }

    @Test fun selectionIsBoundToSquadAndDerivedVault() {
        assertTrue(f.vault.matches(f.squad))
        assertFails { BrowserVault.available(f.squad, f.creator) }
        val zero = f.squad.vaults.first()
        listOf(
            emptyList(), listOf(zero, zero), listOf(zero.copy(address = f.creator)),
            listOf(zero.copy(index = 256L)), listOf(zero.copy(index = -1L)),
        ).forEach { rows ->
            val snapshot = f.squad.copy(vaults = rows)
            assertFails { BrowserVault.available(snapshot, snapshot.multisig) }
            assertFalse(f.vault.matches(snapshot))
        }
    }

    @Test fun parserRejectsExtraFieldsEscapedAndDuplicateKeysNestedOrOversizedInput() {
        val approved = f.propose(f.uuid, f.packet())
        val decoded = assertIs<BrowserRequest.Propose>(BrowserRequest.read(approved))
        assertContentEquals(f.packet(), decoded.bytes)
        decoded.bytes.fill(0)
        assertContentEquals(f.packet(), decoded.bytes)
        listOf(
            """{"action":"connect","quiet":true}""", """{"action":"connect","action":"connect"}""",
            """{"\u0061ction":"connect"}""", """{"action":["connect"]}""", """{"action":"signMessage"}""",
            """{"action":"sendTransaction"}""", """{"action":"disconnect"}""", "null", "{".repeat(3000),
            approved.replace("mainnet", "devnet"), approved.replace(f.uuid, "1-1-1-1-1"),
            approved.replace(f.vault.address.value, "no"), approved.replace("transaction", "bytes"),
            approved.replace("transaction\":\"", "transaction\":\"!"), f.propose(f.uuid, byteArrayOf()),
            f.propose(f.uuid, ByteArray(1233)), f.propose(f.uuid, byteArrayOf(1)).replace("AQ==", "AQ"),
        ).forEachIndexed { i, body -> assertFails("Rejected case $i") { BrowserRequest.read(body) } }
    }
}
