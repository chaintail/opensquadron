package com.opensquadron.app.auth

import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import com.opensquadron.app.wallet.WalletTrips

/** Whether the app shows its content. */
enum class LockState {
    /** Content hidden until the person confirms with a fingerprint or the screen lock. */
    Locked,

    /** Content shown. */
    Unlocked,

    /** The phone has no screen lock, so there is nothing to confirm against; content shown. */
    NoScreenLock,
}

/**
 * The app lock. It starts locked, unlocks when the person confirms presence, and locks again when
 * the app comes back after [relockAfterMillis] or more in the background. Trips to a wallet
 * (reported through [WalletTrips]) do not count as background time.
 */
class AppLock(
    val relockAfterMillis: Long = 60_000L,
    private val clock: () -> Long = { SystemClock.elapsedRealtime() },
) : WalletTrips {
    private val current = MutableStateFlow(LockState.Locked)
    val state: StateFlow<LockState> = current.asStateFlow()

    private var backgroundSince: Long? = null
    private var walletTrips = 0
    private var inBackground = false

    /** The person confirmed. */
    @Synchronized
    fun unlocked() {
        current.value = LockState.Unlocked
    }

    /** The phone has no screen lock. */
    @Synchronized
    fun noScreenLock() {
        current.value = LockState.NoScreenLock
    }

    /** The app left the screen. */
    @Synchronized
    fun onBackground() {
        inBackground = true
        if (walletTrips == 0 && backgroundSince == null) backgroundSince = clock()
    }

    /** The app is back on the screen. */
    @Synchronized
    fun onForeground() {
        inBackground = false
        val since = backgroundSince ?: return
        backgroundSince = null
        if (current.value != LockState.Locked && clock() - since >= relockAfterMillis) {
            current.value = LockState.Locked
        }
    }

    /** Locks now, for "Lock" in settings. */
    @Synchronized
    fun lockNow() {
        current.value = LockState.Locked
    }

    @Synchronized
    override fun begin() {
        walletTrips++
    }

    @Synchronized
    override fun end() {
        if (walletTrips == 0) return
        walletTrips--
        // A wallet can time out before the user returns. Android won't send a second onStop.
        if (walletTrips == 0 && inBackground && backgroundSince == null) backgroundSince = clock()
    }

    companion object {
        /** The lock for the app process. */
        val Main: AppLock by lazy { AppLock() }
    }
}
