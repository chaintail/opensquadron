package com.opensquadron.app.push

import android.content.Context
import android.content.Intent
import android.net.Uri
import opensquadron.chaincore.model.PushType
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.shell.ShellActivity

/** Parsed destination from a notification tap (either app-posted or system-posted FCM). */
data class PushTap(
    val type: PushType?,
    val link: AppLink,
)

/**
 * Intent builders and extractors connecting notifications to [ShellActivity] navigation.
 *
 * Every app-posted notification builds an `ACTION_VIEW` intent carrying the canonical
 * `opensquadron://s/<multisig>/p/<index>` (or `opensquadron://s/<multisig>`) URI plus push
 * extras, so [com.opensquadron.app.shell.Shell]'s `NavHost` opens S10 directly on both cold start and
 * `onNewIntent`. Background FCM system-tray taps (which arrive with `MAIN` and extras only) are
 * normalized into the same `ACTION_VIEW` URI by [normalizeForNavigation].
 */
object PushIntents {
    /** Marker set on every notification intent posted by [PushNotifier]. */
    const val EXTRA_FROM_PUSH = "opensquadron.push"
    const val EXTRA_TYPE = PushMessage.KEY_TYPE
    const val EXTRA_MULTISIG = PushMessage.KEY_MULTISIG
    const val EXTRA_INDEX = PushMessage.KEY_INDEX
    /** Standard Firebase extra present when Android launches the app from a background FCM tray tap. */
    const val EXTRA_GOOGLE_MESSAGE_ID = "google.message_id"

    /** Builds the activity intent fired when the user taps a notification for [message]. */
    fun openIntent(context: Context, message: PushMessage): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(message.link.appUri), context, ShellActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_FROM_PUSH, true)
            .putExtra(EXTRA_TYPE, message.type.wireName())
            .putExtra(EXTRA_MULTISIG, message.multisig.value)
            .apply { message.index?.let { putExtra(EXTRA_INDEX, it.value) } }

    /**
     * Extracts a [PushTap] from [intent] if it came from an OpenSquadron notification or a
     * background Firebase notification tap. Returns null for Recents replays and invalid payloads.
     */
    fun tap(intent: Intent?): PushTap? {
        if (intent == null || AppLinks.fromHistory(intent.flags)) return null
        val extras = intent.extras ?: return null
        val fromPush = extras.getBoolean(EXTRA_FROM_PUSH, false) ||
            extras.containsKey(EXTRA_GOOGLE_MESSAGE_ID)
        if (!fromPush) return null

        val type = parsePushType(extras.getString(EXTRA_TYPE))
        val link = linkFromExtras(extras) ?: AppLinks.parse(intent) ?: return null
        return PushTap(type = type, link = link)
    }

    /**
     * Unified destination extractor for [ShellActivity]: accepts notification taps (including
     * background FCM extras), `opensquadron://` links, and verified `https://<webHost>/s/...` links.
     */
    fun linkFrom(
        intent: Intent?,
        allowedHosts: Set<String> = AppLinks.defaultHosts(),
    ): AppLink? = tap(intent)?.link ?: AppLinks.parse(intent, allowedHosts)

    /**
     * Returns an `ACTION_VIEW` intent carrying the canonical `opensquadron://` URI when [intent]
     * is a valid notification tap or deep/HTTPS link, so `NavController.handleDeepLink` routes
     * background FCM taps and `/proposals/<index>` HTTPS links to S10 identically to `opensquadron://`.
     * Returns null when [intent] was replayed from Recents or does not carry a valid link.
     */
    fun normalizeForNavigation(
        intent: Intent?,
        allowedHosts: Set<String> = AppLinks.defaultHosts(),
    ): Intent? {
        val link = linkFrom(intent, allowedHosts) ?: return null
        return Intent(intent)
            .setAction(Intent.ACTION_VIEW)
            .setData(Uri.parse(link.appUri))
    }

    private fun linkFromExtras(extras: android.os.Bundle): AppLink? {
        val rawMultisig = extras.getString(EXTRA_MULTISIG)?.takeIf { it.isNotBlank() } ?: return null
        val multisig = AppLinks.parseAddress(rawMultisig) ?: return null
        val rawIndex = extras.getString(EXTRA_INDEX)?.takeIf { it.isNotBlank() }
        return if (rawIndex == null) {
            AppLink.Squadron(multisig)
        } else {
            val index = AppLinks.parseIndex(rawIndex) ?: return null
            AppLink.Proposal(multisig, index)
        }
    }
}
