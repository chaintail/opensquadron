package opensquadron.push

import android.app.Service
import android.content.Intent
import android.os.IBinder
import opensquadron.feature.links.AppLink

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
 * Builds cleanly without `app/google-services.json` and without Firebase Messaging on the
 * classpath. When the build-file change request adds optional `com.google.firebase:firebase-messaging`
 * alongside `google-services.json`, the FCM-enabled variant extends `FirebaseMessagingService` and
 * forwards `onNewToken` to [handleNewToken] and `onMessageReceived` to [handleRemoteData].
 */
class PushService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        stopSelf(startId)
        return START_NOT_STICKY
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
