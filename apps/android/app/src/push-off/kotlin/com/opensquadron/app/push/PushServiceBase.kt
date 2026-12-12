package com.opensquadron.app.push

import android.app.Service
import android.content.Intent
import android.os.IBinder

/**
 * [PushService]'s base in a build without `app/google-services.json`: a plain [Service]. Its
 * manifest entry is disabled (`${pushEnabled}` is false), so nothing binds or starts it.
 */
abstract class PushServiceBase : Service() {
    /** A refreshed registration token. */
    protected abstract fun onPushToken(token: String)

    /** One incoming message: its id, data and the system notification's title and body. */
    protected abstract fun onPushData(messageId: String?, data: Map<String, String>, title: String?, body: String?)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        stopSelf(startId)
        return START_NOT_STICKY
    }
}

internal object FirebasePush : PushTokenSource {
    val project: String? = null
    override suspend fun token(): String? = null
}
