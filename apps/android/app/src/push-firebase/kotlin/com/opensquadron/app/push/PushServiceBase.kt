package com.opensquadron.app.push

import com.google.firebase.messaging.FirebaseMessagingService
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
