package com.opensquadron.app.push

import com.opensquadron.app.feature.links.AppLink

/**
 * Process-level hooks connecting [PushService] to the app's [PushRegistrar], [PushScope], and
 * active screen state without requiring a custom `Application` subclass in this package.
 */
object PushRuntime {
    data class Hooks(
        val onNewToken: (String) -> Unit,
        val recipient: () -> PushRecipient?,
        val isForeground: () -> Boolean = { ForegroundTracker.isForeground },
        val activeLink: () -> AppLink? = { null },
    )

    @Volatile private var hooks: Hooks? = null

    fun attach(hooks: Hooks) {
        this.hooks = hooks
    }

    fun detach() {
        hooks = null
    }

    internal fun current(): Hooks? = hooks
}

/**
 * Push messaging service declared in `AndroidManifest.xml` (`android:enabled="${pushEnabled}"`).
 *
 * [PushServiceBase] comes from `app/src/push-firebase` when `app/google-services.json` is present
 * (a `FirebaseMessagingService` whose `onNewToken` and `onMessageReceived` arrive at
 * [handleNewToken] and [handleRemoteData]) and from `app/src/push-off` otherwise (a plain service
 * with no Firebase dependency).
 */
class PushService : PushServiceBase() {
    override fun onPushToken(token: String) = handleNewToken(token)

    override fun onPushData(messageId: String?, data: Map<String, String>, title: String?, body: String?) {
        handleRemoteData(messageId, data, title, body)
    }

    /** Delivers a refreshed FCM token to the attached [PushRegistrar]. */
    fun handleNewToken(token: String) {
        if (token.isBlank()) return
        PushRuntime.current()?.onNewToken?.invoke(token)
    }

    /**
     * Parses, checks recipient scope, and shows an incoming push message through [PushNotifier].
     * Returns true when a notification was posted.
     */
    fun handleRemoteData(
        messageId: String?,
        data: Map<String, String>,
        notificationTitle: String? = null,
        notificationBody: String? = null,
    ): Boolean {
        val message = PushMessage.fromData(
            id = messageId,
            data = data,
            fallbackTitle = notificationTitle,
            fallbackBody = notificationBody,
        ) ?: return false
        val hooks = PushRuntime.current() ?: return false
        return PushNotifier(this).show(
            message = message,
            foreground = hooks.isForeground(),
            recipient = hooks.recipient(),
            activeLink = hooks.activeLink(),
        )
    }
}
