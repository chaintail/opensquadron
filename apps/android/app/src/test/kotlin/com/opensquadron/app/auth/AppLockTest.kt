package com.opensquadron.app.auth

import kotlin.test.assertEquals
import org.junit.Test

class AppLockTest {

    @Test
    fun startsLockedAndTransitionsOnUnlockNoScreenLockAndLockNow() {
        var now = 1_000L
        val lock = AppLock(relockAfterMillis = 60_000L, clock = { now })

        assertEquals(LockState.Locked, lock.state.value)
        lock.unlocked()
        assertEquals(LockState.Unlocked, lock.state.value)
        lock.lockNow()
        assertEquals(LockState.Locked, lock.state.value)
        lock.noScreenLock()
        assertEquals(LockState.NoScreenLock, lock.state.value)
    }

    @Test
    fun relocksOnlyAfterTimeoutInBackground() {
        var now = 10_000L
        val lock = AppLock(relockAfterMillis = 60_000L, clock = { now })
        lock.unlocked()

        // Short trip to background (< 60 s) keeps app unlocked.
        lock.onBackground()
        now += 59_999L
        lock.onForeground()
        assertEquals(LockState.Unlocked, lock.state.value)

        // Exact boundary (>= 60 s) relocks.
        lock.onBackground()
        now += 60_000L
        lock.onForeground()
        assertEquals(LockState.Locked, lock.state.value)
    }

    @Test
    fun walletTripsDoNotCountAsBackgroundTime() {
        var now = 5_000L
        val lock = AppLock(relockAfterMillis = 60_000L, clock = { now })
        lock.unlocked()

        // Nested trips (e.g. connect/sign overlap protection) suppress background timestamping.
        lock.begin()
        lock.begin()
        lock.onBackground()
        now += 180_000L
        lock.onForeground()
        lock.end()
        assertEquals(LockState.Unlocked, lock.state.value)

        // Still one active trip; another background does not start timer.
        lock.onBackground()
        now += 120_000L
        lock.onForeground()
        lock.end()
        assertEquals(LockState.Unlocked, lock.state.value)

        // Extra end() calls never push trip count negative.
        lock.end()
        lock.onBackground()
        now += 60_000L
        lock.onForeground()
        assertEquals(LockState.Locked, lock.state.value)
    }

    @Test
    fun aWalletTimeoutRestartsTheBackgroundClockOnlyAfterTheLastTrip() {
        var now = 1_000L
        val lock = AppLock(relockAfterMillis = 60_000L, clock = { now })
        lock.unlocked()
        lock.begin()
        lock.begin()
        lock.onBackground()
        now += 180_000L
        lock.end()
        now += 120_000L
        lock.end()
        now += 59_999L
        lock.onForeground()
        assertEquals(LockState.Unlocked, lock.state.value)

        lock.begin()
        lock.onBackground()
        now += 180_000L
        lock.end()
        now += 30_000L
        lock.end() // An extra cleanup must not reset the clock.
        now += 30_000L
        lock.onForeground()
        assertEquals(LockState.Locked, lock.state.value)
    }

    @Test
    fun noScreenLockRelocksAfterBackgroundSoDeviceSecurityIsRechecked() {
        var now = 0L
        val lock = AppLock(relockAfterMillis = 60_000L, clock = { now })
        lock.noScreenLock()

        lock.onBackground()
        now += 60_000L
        lock.onForeground()
        assertEquals(LockState.Locked, lock.state.value)
    }

    @Test
    fun biometricErrorCodesMapToPresenceResults() {
        assertEquals(PresenceResult.Cancelled, PlatformPresence.errorResult(PlatformPresence.ERROR_CANCELED, "canceled"))
        assertEquals(PresenceResult.Cancelled, PlatformPresence.errorResult(PlatformPresence.ERROR_USER_CANCELED, "user"))
        assertEquals(PresenceResult.Cancelled, PlatformPresence.errorResult(PlatformPresence.ERROR_NEGATIVE_BUTTON, "neg"))
        assertEquals(PresenceResult.NoScreenLock, PlatformPresence.errorResult(PlatformPresence.ERROR_NO_DEVICE_CREDENTIAL, "none"))
        assertEquals(PresenceResult.Failed("sensor busy"), PlatformPresence.errorResult(7, "sensor busy"))
    }
}
