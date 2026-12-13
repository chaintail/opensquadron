package com.opensquadron.app.feature.links

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.feature.send.parseRawRecipient
import com.opensquadron.app.feature.squadrons.*
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.ShellActivity
import com.opensquadron.app.shell.navigationIntent
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.test.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34])
class ProposalLinksTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val host = BuildConfig.WEB_HOST
    private val address = multisig.value
    private val prefix = "https://$host/s/$address/proposals/"
    private val link = AppLink.Proposal(multisig, U64("18446744073709551615"))

    @Test fun sharedAddressRoundTripsWithExactPositiveNumbersAndNoPrivateFields() {
        for (number in listOf("1", "9007199254740993", "18446744073709551615")) {
            val proposal = AppLink.Proposal(multisig, U64(number))
            val uri = prefix + number
            assertEquals(uri, proposal.httpsUri())
            assertEquals(proposal, AppLinks.sharedProposal(uri))
            assertEquals(proposal, parseLookup(uri))
            assertEquals("proposal/$address/$number", AppLinks.resolveRoute(proposal, ShellRegistry.features))
            val share = AppLinks.shareIntent(proposal)
            assertEquals(Intent.ACTION_SEND, share.action)
            assertEquals("text/plain", share.type)
            assertEquals(setOf(Intent.EXTRA_TEXT), share.extras?.keySet())
            assertEquals(uri, share.getStringExtra(Intent.EXTRA_TEXT))
            assertNull(share.data)
            assertNull(share.clipData)
            assertNull(share.component)
            assertEquals(0, share.flags)
            for (legacy in listOf(proposal.appUri, "https://$host${proposal.path}")) {
                assertEquals(proposal, AppLinks.parse(Intent.ACTION_VIEW, legacy))
                assertNull(parseLookup(legacy))
            }
        }
        for (number in listOf("0", "18446744073709551616")) {
            assertFailsWith<IllegalArgumentException> { AppLink.Proposal(multisig, U64(number)).httpsUri() }
        }
        assertFailsWith<IllegalArgumentException> { AppLink.Proposal(Address("1".repeat(44)), U64("1")).httpsUri() }
    }

    @Test fun rejectsForgedOriginsEncodedPathsUnexpectedParametersAndInvalidNumbers() {
        val good = prefix + "1"
        val attacks = listOf(
            good.replace(host, "evil.example"), good.replace(host, "$host.other.example"),
            good.replace(host, "$host@evil.example"), good.replace(host, "user@$host"),
            good.replace(host, "$host:"), good.replace(host, "$host:443"), good.replace(host, "$host."),
            good.replace(host, host.uppercase()), good.replace("https:", "http:"),
            good.replace("/s/", "/%73/"), good.replace("/proposals/", "%2Fproposals/"),
            good.replace(address, "1".repeat(44)), good.replace(address, "not-a-key"),
            good.replace("/proposals/", "/proposals//"), good + "/", good + "?",
            good + "#", good + "#approve", good + "?rpc=x", good + "/execute",
            "opensquadron://s/$address/p/1?approve=true", "opensquadron://s/$address/p/0",
            " $good", "$good\n", "x".repeat(257),
        ) + listOf("", "0", "02", "-1", "+1", "2.0", "1e6", "1 2", "1%2f2", "%31", "١",
            "18446744073709551616", "9".repeat(24)).map { prefix + it }
        for (value in attacks) {
            assertNull(AppLinks.parse(Intent.ACTION_VIEW, value), value)
            assertNull(AppLinks.sharedProposal(value), value)
            assertNull(parseLookup(value), value)
        }
        assertNull(AppLinks.parse(Intent.ACTION_SEND, good))
        assertNull(AppLinks.parse(Intent(Intent.ACTION_VIEW, Uri.parse(good))
            .addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)))
    }

    @Test fun launcherPreservesItsAndroidLifecycleFilterButDropsGrantsAndRouteExtras() {
        val raw = Intent.makeMainActivity(android.content.ComponentName(app, ShellActivity::class.java))
            .putExtra("android-support-nav:controller:deepLinkIds", intArrayOf(1, 2))
            .putExtra("index", "7").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        raw.clipData = android.content.ClipData.newPlainText("untrusted", "data")
        val safe = navigationIntent(app, raw)
        assertTrue(raw.filterEquals(safe))
        assertNull(safe.extras)
        assertNull(safe.clipData)
        assertEquals(0, safe.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
        assertNull(AppLinks.parse(safe))
    }

    @Test fun sanitizedIntentsCannotInjectGraphDestinationsOrArguments() {
        val raw = Intent(Intent.ACTION_VIEW, Uri.parse(link.httpsUri()))
            .putExtra("android-support-nav:controller:deepLinkIds", intArrayOf(1, 2))
            .putExtra("multisig", member.value).putExtra("index", "4").putExtra("action", "approve")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val safe = navigationIntent(app, raw)
        assertEquals(link, AppLinks.parse(safe))
        assertNull(safe.extras)
        assertEquals(0, safe.flags)
        for (rejected in listOf(
            Intent(raw).setData(Uri.parse(link.httpsUri() + "#bad")),
            Intent(raw).setAction(Intent.ACTION_SEND), Intent(raw).putExtra("google.message_id", "spoof"),
            Intent(raw).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY),
        )) {
            val blank = navigationIntent(app, rejected)
            assertNull(blank.data)
            assertNull(blank.extras)
            assertNull(AppLinks.parse(blank))
        }
    }

    @Test fun actualActivityDropsCallerExtrasOnColdAndWarmDeliveryBeforeItCanResume() {
        val incoming = Intent(Intent.ACTION_VIEW, Uri.parse(link.httpsUri())).putExtra("action", "execute")
        val controller = Robolectric.buildActivity(ShellActivity::class.java, incoming).create()
        try {
            val activity = controller.get()
            assertEquals(link, AppLinks.parse(activity.intent))
            assertNull(activity.intent.extras)
            val next = link.copy(index = U64("2"))
            controller.newIntent(Intent(Intent.ACTION_VIEW, Uri.parse(next.httpsUri())).putExtra("index", "9"))
            assertEquals(next, AppLinks.parse(activity.intent))
            assertNull(activity.intent.extras)
            controller.newIntent(Intent(incoming).setData(Uri.parse(link.httpsUri() + "?x=1")))
            assertNull(activity.intent.data)
            assertNull(activity.intent.extras)
        } finally {
            controller.destroy()
        }
    }

    @Test fun screenSizedQrLinksNeverBecomeRecipientsOrChangeSquadronCodes() {
        for (side in listOf(224, 383, 448, 672)) {
            val rgba = qrPixels(link, side)
            assertEquals(side * side, rgba.size)
            assertTrue(rgba.all { it == Color.WHITE || it == Color.BLACK })
            assertEquals(link, decodeQr(side, side, rgba, ::parseLookup))
            assertNull(readQr(side, side, rgba))
            assertNull(readQr(side, side, rgba, ::parseRawRecipient))
        }
        val group = AppLink.Squadron(multisig)
        assertEquals("https://$host/s/$address", group.httpsUri())
        assertEquals(group, decodeQr(512, 512, qrPixels(multisig), ::parseLookup))
        assertEquals(multisig, readQr(512, 512, qrPixels(multisig)))
        assertNull(AppLinks.sharedProposal(group.httpsUri()))
    }

    @Test fun aLargeQrScreenshotIsSampledAndDecodedFromLocalContentOnly() {
        val uri = Uri.parse("content://local.example/shared/screenshot.png")
        val resolver = app.contentResolver
        shadowOf(resolver).registerInputStream(uri, ByteArrayInputStream(screenshot(link)))
        val image = assertNotNull(imageFrom(resolver, uri))
        val w = image.width
        val h = image.height
        assertTrue(w <= 1600 && h <= 1600)
        val pixels = IntArray(w * h)
        image.getPixels(pixels, 0, w, 0, 0, w, h)
        image.recycle()
        assertEquals(link, decodeQr(w, h, pixels, ::parseLookup))
        assertNull(imageFrom(resolver, Uri.parse("file:///local.png")))
        assertNull(imageFrom(resolver, Uri.parse("https://images.invalid/test.png")))
        shadowOf(resolver).registerInputStream(uri, ByteArrayInputStream(byteArrayOf(1, 2, 3)))
        assertNull(imageFrom(resolver, uri))
    }

    @Test fun queuedLinkExpiresAndCannotBeConsumedMoreThanOnce() {
        var now = 5_000L
        val queue = PendingLinkStore(InMemoryLinkStore(), { now }, ttlMs = 2_000)
        queue.offer(link, LinkSource.AppLink)
        now += 2_001
        assertNull(queue.consume())
        val incoming = Intent(Intent.ACTION_VIEW, Uri.parse(link.httpsUri()))
        queue.receive(incoming)
        assertNull(incoming.data)
        assertEquals(link, queue.consume()?.link)
        assertNull(queue.consume())
    }
}

internal fun screenshot(link: AppLink): ByteArray {
    val bitmap = Bitmap.createBitmap(1080, 2340, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.rgb(30, 45, 38))
    val side = 640
    bitmap.setPixels(qrPixels(link, side), 0, side, (1080 - side) / 2, 740, side, side)
    val png = ByteArrayOutputStream()
    check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, png))
    bitmap.recycle()
    return png.toByteArray()
}
