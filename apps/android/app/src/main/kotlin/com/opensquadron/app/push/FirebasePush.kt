package com.opensquadron.app.push

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Bundle
import java.lang.reflect.Proxy
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/** Supplies this device's FCM registration token, or null when push is disabled in this build. */
fun interface PushTokenSource {
    suspend fun token(): String?
}

/**
 * Optional Firebase Messaging bridge.
 *
 * A build without `app/google-services.json` (or without the optional Firebase Messaging
 * dependency) never initializes Firebase; [enabled] returns false and [token] returns null with
 * no compile-time Firebase dependency. When both `google-services.json` and `firebase-messaging`
 * are present, this bridge resolves the live FCM registration token.
 */
object FirebasePush : PushTokenSource {
    private const val FIREBASE_APP_CLASS = "com.google.firebase.FirebaseApp"
    private const val FIREBASE_MESSAGING_CLASS = "com.google.firebase.messaging.FirebaseMessaging"
    private const val ON_COMPLETE_LISTENER_CLASS = "com.google.android.gms.tasks.OnCompleteListener"

    fun enabled(context: Context): Boolean = try {
        val appClass = Class.forName(FIREBASE_APP_CLASS)
        val getApps = appClass.getMethod("getApps", Context::class.java)
        val apps = getApps.invoke(null, context.applicationContext) as? List<*>
        apps?.isNotEmpty() == true
    } catch (_: Throwable) {
        false
    }

    override suspend fun token(): String? = suspendCancellableCoroutine { cont ->
        try {
            val messagingClass = Class.forName(FIREBASE_MESSAGING_CLASS)
            val listenerClass = Class.forName(ON_COMPLETE_LISTENER_CLASS)
            val messaging = messagingClass.getMethod("getInstance").invoke(null)
            val task = messagingClass.getMethod("getToken").invoke(messaging)
            if (task == null) {
                if (cont.isActive) cont.resume(null)
                return@suspendCancellableCoroutine
            }
            val listener = Proxy.newProxyInstance(
                listenerClass.classLoader,
                arrayOf(listenerClass),
            ) { _, method, args ->
                if (method.name == "onComplete" && cont.isActive) {
                    val completed = args?.firstOrNull()
                    val result = try {
                        val ok = completed?.javaClass?.getMethod("isSuccessful")?.invoke(completed) as? Boolean
                        if (ok == true) {
                            (completed.javaClass.getMethod("getResult").invoke(completed) as? String)
                                ?.takeIf { it.isNotBlank() }
                        } else {
                            null
                        }
                    } catch (_: Throwable) {
                        null
                    }
                    cont.resume(result)
                }
                null
            }
            task.javaClass.getMethod("addOnCompleteListener", listenerClass).invoke(task, listener)
        } catch (_: Throwable) {
            if (cont.isActive) cont.resume(null)
        }
    }
}

/** Tracks whether any OpenSquadron activity is currently started (visible). */
object ForegroundTracker : Application.ActivityLifecycleCallbacks {
    @Volatile private var startedCount = 0

    val isForeground: Boolean get() = startedCount > 0

    override fun onActivityStarted(activity: Activity) {
        synchronized(this) { startedCount++ }
    }

    override fun onActivityStopped(activity: Activity) {
        synchronized(this) { startedCount = (startedCount - 1).coerceAtLeast(0) }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
}
