package com.opensquadron.app.auth

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

/** The answer to a presence check. */
sealed interface PresenceResult {
    data object Confirmed : PresenceResult
    data object Cancelled : PresenceResult
    data object NoScreenLock : PresenceResult
    data class Failed(val message: String) : PresenceResult
}

/** Asks the person to confirm they are holding the phone. */
fun interface PresenceCheck {
    suspend fun confirm(title: String, subtitle: String): PresenceResult
}

/**
 * The platform check: a strong biometric or the screen lock through `BiometricPrompt` on Android 10
 * and later, the screen-lock confirmation before that. Nothing from the check leaves the system.
 */
class PlatformPresence(private val activity: ComponentActivity) : PresenceCheck {

    override suspend fun confirm(title: String, subtitle: String): PresenceResult {
        val keyguard = activity.getSystemService(KeyguardManager::class.java)
        if (keyguard == null || !keyguard.isDeviceSecure) return PresenceResult.NoScreenLock
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> prompt(title, subtitle)
            else -> confirmCredential(keyguard, title, subtitle)
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private suspend fun prompt(title: String, subtitle: String): PresenceResult {
        val builder = BiometricPrompt.Builder(activity).setTitle(title).setSubtitle(subtitle)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            )
        } else {
            @Suppress("DEPRECATION")
            builder.setDeviceCredentialAllowed(true)
        }
        val prompt = builder.build()
        return suspendCancellableCoroutine { continuation ->
            val cancel = CancellationSignal()
            continuation.invokeOnCancellation { cancel.cancel() }
            prompt.authenticate(
                cancel,
                activity.mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (continuation.isActive) continuation.resume(PresenceResult.Confirmed)
                    }

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        if (!continuation.isActive) return
                        continuation.resume(errorResult(errorCode, errString))
                    }
                },
            )
        }
    }

    private suspend fun confirmCredential(keyguard: KeyguardManager, title: String, subtitle: String): PresenceResult {
        @Suppress("DEPRECATION")
        val intent: Intent = keyguard.createConfirmDeviceCredentialIntent(title, subtitle)
            ?: return PresenceResult.NoScreenLock
        return suspendCancellableCoroutine { continuation ->
            val key = "com.opensquadron.app.auth.presence.${counter.incrementAndGet()}"
            val registered = arrayOfNulls<ActivityResultLauncher<Intent>>(1)
            val launcher = activity.activityResultRegistry.register(key, ActivityResultContracts.StartActivityForResult()) { result ->
                registered[0]?.unregister()
                if (continuation.isActive) {
                    continuation.resume(
                        if (result.resultCode == Activity.RESULT_OK) PresenceResult.Confirmed else PresenceResult.Cancelled,
                    )
                }
            }
            registered[0] = launcher
            continuation.invokeOnCancellation { launcher.unregister() }
            launcher.launch(intent)
        }
    }

    internal companion object {
        val counter = AtomicInteger()

        /** Error codes from `BiometricPrompt` (values fixed by the platform). */
        const val ERROR_CANCELED = 5
        const val ERROR_USER_CANCELED = 10
        const val ERROR_NEGATIVE_BUTTON = 13
        const val ERROR_NO_DEVICE_CREDENTIAL = 14

        internal fun errorResult(code: Int, message: CharSequence): PresenceResult = when (code) {
            ERROR_CANCELED, ERROR_USER_CANCELED, ERROR_NEGATIVE_BUTTON -> PresenceResult.Cancelled
            ERROR_NO_DEVICE_CREDENTIAL -> PresenceResult.NoScreenLock
            else -> PresenceResult.Failed(message.toString())
        }
    }
}
