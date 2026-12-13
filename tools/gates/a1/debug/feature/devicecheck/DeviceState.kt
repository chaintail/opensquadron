package com.opensquadron.app.feature.devicecheck

import android.content.Context
import android.content.pm.verify.domain.DomainVerificationManager
import android.content.pm.verify.domain.DomainVerificationUserState
import android.os.Build
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.seeker.WalletList
import com.opensquadron.app.wallet.Authorization
import com.opensquadron.app.wallet.LocalReceipt
import com.opensquadron.app.wallet.LocalSignIn
import com.opensquadron.app.wallet.WalletBridge
import com.opensquadron.app.wallet.WalletFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeoutOrNull

internal enum class Eligibility(val detail: String) {
    WrongPhone("This check requires a Seeker. Normal wallet access is unchanged."),
    Reading("Checking installed wallets…"),
    Unknown("Android didn’t return the wallet list. Check again."),
    Missing("The built-in Seed Vault Wallet is unavailable. Check its setup in Wallet."),
    Locked("Set a phone screen lock and unlock OpenSquadron before this check."),
    Connect("Choose Seed Vault Wallet on the Wallet page first."),
    Ready("This phone and the selected wallet match the Seeker profile. Hardware acceptance still needs a device recording."),
}

internal fun eligibility(phone: Boolean, list: WalletList?, lock: LockState, grant: Authorization?): Eligibility = when {
    !phone -> Eligibility.WrongPhone
    list == null -> Eligibility.Reading
    list.failed -> Eligibility.Unknown
    list.seedWallet == null -> Eligibility.Missing
    lock != LockState.Unlocked -> Eligibility.Locked
    grant == null || grant.walletPackage != list.seedWallet?.packageName || grant.authToken.isBlank() -> Eligibility.Connect
    else -> Eligibility.Ready
}

internal enum class Push(val label: String) {
    Off("FCM not configured in this build"),
    Blocked("Android notifications blocked"),
    Enabled("FCM configured and notifications allowed"),
    Unchecked("Notification settings unavailable"),
}

internal enum class Links(val label: String) {
    Verified("Android verified this domain"),
    Selected("User selected this app for the domain"),
    Unverified("Domain not verified or selected"),
    Disabled("Opening supported links is off"),
    Unknown("Domain status unavailable"),
}

/** OS state only. Does not request notification access, register a device or open an external URL. */
internal data class PhoneStatus(val push: Push, val links: Links)

internal fun phoneStatus(context: Context): PhoneStatus {
    val push = when {
        !BuildConfig.PUSH_ENABLED -> Push.Off
        else -> when (runCatching { LocalAlerts(context).allowed }.getOrNull()) {
            true -> Push.Enabled
            false -> Push.Blocked
            null -> Push.Unchecked
        }
    }
    val links = if (Build.VERSION.SDK_INT < 31) Links.Unknown else runCatching {
        val result = context.getSystemService(DomainVerificationManager::class.java)
            ?.getDomainVerificationUserState(context.packageName) ?: return@runCatching Links.Unknown
        if (!result.isLinkHandlingAllowed) return@runCatching Links.Disabled
        when (result.hostToStateMap[BuildConfig.WEB_HOST]) {
            DomainVerificationUserState.DOMAIN_STATE_VERIFIED -> Links.Verified
            DomainVerificationUserState.DOMAIN_STATE_SELECTED -> Links.Selected
            DomainVerificationUserState.DOMAIN_STATE_NONE -> Links.Unverified
            else -> Links.Unknown
        }
    }.getOrDefault(Links.Unknown)
    return PhoneStatus(push, links)
}

/** State is held by this composition alone and is discarded on lock, exit or account change. */
internal class Rehearsal(
    private val bridge: WalletBridge,
    private val valid: suspend () -> Boolean,
    private val now: () -> Long = System::currentTimeMillis,
    private val elapsed: () -> Long = SystemClock::elapsedRealtime,
) {
    var review by mutableStateOf<LocalSignIn?>(null)
        private set
    var receipt by mutableStateOf<LocalReceipt?>(null)
        private set
    var problem by mutableStateOf<String?>(null)
        private set
    var busy by mutableStateOf(false)
        private set
    private var task: Job? = null

    fun start(expected: Authorization) {
        if (busy || review != null || bridge.authorization != expected) return
        receipt = null
        problem = null
        review = runCatching { LocalSignIn.prepare(expected, now(), elapsed()) }.getOrNull()
        if (review == null) problem = "Couldn’t prepare this check. Verify the wallet and phone clock."
    }

    fun clear(reason: String? = null) {
        review = null
        receipt = null
        problem = reason
        busy = false
        task?.cancel()
        task = null
    }

    fun tick(): Long {
        val current = review ?: return 0L
        val left = current.remaining(now(), elapsed())
        if (left == 0L) clear(EXPIRED)
        return left
    }

    suspend fun confirm(request: LocalSignIn) {
        currentCoroutineContext().ensureActive()
        if (review !== request || busy || tick() == 0L) return
        task = currentCoroutineContext()[Job]
        busy = true
        try {
            val proof = withTimeoutOrNull(request.remaining(now(), elapsed())) {
                request.confirm(bridge, now, elapsed) { review === request && valid() }
            }
            currentCoroutineContext().ensureActive()
            if (review !== request) return
            if (proof == null) problem = EXPIRED else receipt = proof
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (review === request) problem = when (error) {
                is WalletFailure.Declined -> "The wallet declined. Start a new check when ready."
                is WalletFailure.NoWallet -> "Seed Vault Wallet is unavailable. Check your wallet setup."
                is WalletFailure.NotAuthorized -> "The grant, account or signature couldn’t be verified. Reconnect in Wallet before trying again."
                else -> "The wallet didn’t complete this check. Check message support and try again."
            }
        } finally {
            if (review === request) {
                review = null
                busy = false
                task = null
            }
        }
    }

    private companion object {
        const val EXPIRED = "This check expired. Review a new message to try again."
    }
}
