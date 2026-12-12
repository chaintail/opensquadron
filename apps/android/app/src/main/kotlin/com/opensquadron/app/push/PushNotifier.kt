package com.opensquadron.app.push

import android.Manifest
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicInteger
import com.opensquadron.app.R
import opensquadron.chaincore.model.PushType
import com.opensquadron.app.feature.links.AppLink

/**
 * Posts and clears OpenSquadron notifications on the single `opensquadron` channel.
 *
 * Local tests can open links directly. Member taps are verified after the app unlocks.
 */
class PushNotifier(private val context: Context) {

    /** Creates the notification channel; safe to call on every app start. */
    fun createChannel() {
        NotificationManagerCompat.from(context).createNotificationChannel(
            NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_DEFAULT)
                .setName(CHANNEL_NAME)
                .build(),
        )
    }

    /**
     * Why a remote [message] must not be shown to [recipient], or null when permitted.
     * Drops notifications when signed out, when the squadron is not subscribed, or when the event
     * type is toggled off.
     */
    fun refusal(message: PushMessage, recipient: PushRecipient?): String? = when {
        recipient == null -> "SIGNED_OUT"
        recipient.squadrons.isEmpty() || message.multisig !in recipient.squadrons -> "SQUADRON_NOT_SUBSCRIBED"
        message.type !in recipient.events -> "EVENT_DISABLED"
        else -> null
    }

    /**
     * Background messages with non-blank text always show. While in the foreground, redundant
     * notifications for the exact link already open on screen and passive status updates
     * (`proposal.approved`, `proposal.executed`) are suppressed.
     */
    fun shouldShow(
        message: PushMessage,
        foreground: Boolean,
        activeLink: AppLink? = null,
    ): Boolean {
        if (message.title.isBlank() && message.body.isBlank()) return false
        if (!foreground) return true
        if (activeLink != null && activeLink == message.link) return false
        return message.type in FOREGROUND_TYPES
    }

    /**
     * Shows a remote [message] if permitted for [recipient], allowed by foreground rules, and
     * notifications are enabled on the device. Returns true when posted.
     */
    fun show(
        message: PushMessage,
        foreground: Boolean,
        recipient: PushRecipient?,
        activeLink: AppLink? = null,
    ): Boolean {
        if (refusal(message, recipient) != null) return false
        if (!shouldShow(message, foreground, activeLink)) return false
        return postNotification(message, requireNotNull(recipient).member)
    }

    /**
     * Posts a local notification (for debug verification) using the exact same channel, icon,
     * styling, and S10 `PendingIntent` as remote pushes, without requiring a remote server session.
     */
    fun showLocal(message: PushMessage): Boolean {
        if (message.title.isBlank() && message.body.isBlank()) return false
        return postNotification(message)
    }

    internal fun cancelRemote() {
        runCatching {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            manager.activeNotifications.filter { it.tag == MEMBER_TAG }.forEach { manager.cancel(it.tag, it.id) }
        }
    }

    /** Cancels every active OpenSquadron notification (e.g. on wallet disconnect); returns count. */
    fun cancelShown(): Int = try {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return 0
        val shown = manager.activeNotifications.filter { it.notification.channelId == CHANNEL_ID }
        shown.forEach { manager.cancel(it.tag, it.id) }
        shown.size
    } catch (_: RuntimeException) {
        0
    }

    private fun postNotification(message: PushMessage, member: opensquadron.chaincore.model.Address? = null): Boolean {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return false
        }
        createChannel()
        val notificationId = message.id?.hashCode() ?: ids.incrementAndGet()
        val open = if (member == null) PushIntents.openIntent(context, message)
            else PushIntents.memberIntent(context, member, message)
        val tap = PendingIntent.getActivity(
            context,
            notificationId,
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(SMALL_ICON)
            .setContentTitle(message.title)
            .setContentText(message.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message.body))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build()
        return try {
            if (member == null) manager.notify(notificationId, notification)
            else manager.notify(MEMBER_TAG, notificationId, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    companion object {
        const val CHANNEL_ID = "opensquadron"
        private const val MEMBER_TAG = "member-alert"
        const val CHANNEL_NAME = "OpenSquadron"

        /** Monochrome vector mark from ui-tokens brand resources, tinted by Android. */
        val SMALL_ICON: Int = R.drawable.ic_launcher_monochrome

        private val FOREGROUND_TYPES: Set<PushType> = setOf(
            PushType.V_proposal_new,
            PushType.V_proposal_unlocked,
            PushType.V_position_health,
            PushType.V_agent_proposal,
            PushType.V_policy_breach,
            PushType.V_audit_verdict,
        )

        private val ids = AtomicInteger(1000)
    }
}
