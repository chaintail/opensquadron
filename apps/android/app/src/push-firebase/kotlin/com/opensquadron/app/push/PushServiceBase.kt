package com.opensquadron.app.push

import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import com.google.firebase.messaging.RemoteMessage

/**
 * [PushService]'s base in a build with `app/google-services.json`: Firebase Cloud Messaging
 * delivers tokens and messages here, and they go on to [PushService].
 */
abstract class PushServiceBase : FirebaseMessagingService() {
    /** A refreshed registration token. */
    protected abstract fun onPushToken(token: String)

    /** One incoming message: its id, data and the system notification's title and body. */
    protected abstract fun onPushData(messageId: String?, data: Map<String, String>, title: String?, body: String?)

    override fun onNewToken(token: String) = onPushToken(token)

    override fun onMessageReceived(message: RemoteMessage) =
        onPushData(message.messageId, message.data, message.notification?.title, message.notification?.body)
}

internal object FirebasePush : PushTokenSource {
    val project: String? get() = runCatching {
        val options = FirebaseApp.getInstance().options
        val project = requireNotNull(options.projectId).also { require(it.isNotBlank()) }
        digest("$project/${options.applicationId}")
    }.getOrNull()

    override suspend fun token(): String? = suspendCancellableCoroutine { pending ->
        FirebaseMessaging.getInstance().token.addOnCompleteListener { result ->
            if (pending.isActive) pending.resume(if (result.isSuccessful) result.result else null)
        }
    }
}
