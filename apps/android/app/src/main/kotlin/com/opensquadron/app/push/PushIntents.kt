package com.opensquadron.app.push

import android.content.Context
import android.content.Intent
import android.net.Uri
import com.opensquadron.app.feature.links.AppLink
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.shell.ShellActivity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import opensquadron.chaincore.model.Address

internal class MemberTap(val member: Address, val message: PushMessage)

/** Never give the navigation graph an unverified URI from notification extras. */
object PushIntents {
    private const val MEMBER = "opensquadron.member"
    private const val PUSH = "opensquadron.push"
    private const val GOOGLE_ID = "google.message_id"
    private const val FLAGS = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    private val pending = MutableStateFlow<MemberTap?>(null)
    internal val taps = pending.asStateFlow()

    /** Restored only after verifying the member and, when supplied, the proposal account. */
    internal fun memberIntent(context: Context, member: Address, message: PushMessage): Intent =
        Intent(context, ShellActivity::class.java)
            .addFlags(FLAGS)
            .putExtra(PUSH, true)
            .putExtra(MEMBER, member.value)
            .putExtra(PushMessage.KEY_TYPE, message.type.wireName())
            .putExtra(PushMessage.KEY_MULTISIG, message.multisig.value)
            .apply { message.index?.let { putExtra(PushMessage.KEY_INDEX, it.value) } }

    internal fun parseMember(intent: Intent): MemberTap? = runCatching {
        if (AppLinks.fromHistory(intent.flags) || intent.data != null || intent.hasExtra(GOOGLE_ID) ||
            !intent.getBooleanExtra(PUSH, false)) return null
        val member = AppLinks.parseAddress(intent.getStringExtra(MEMBER) ?: return null) ?: return null
        val data = mutableMapOf<String, String>()
        for (field in listOf(PushMessage.KEY_TYPE, PushMessage.KEY_MULTISIG, PushMessage.KEY_INDEX)) {
            if (intent.hasExtra(field)) data[field] = intent.getStringExtra(field) ?: return null
        }
        MemberTap(member, PushMessage.fromData(null, data) ?: return null)
    }.getOrNull()

    internal fun consume(tap: MemberTap) = pending.compareAndSet(tap, null)

    fun forActivity(context: Context, intent: Intent?): Intent? {
        if (intent == null) return null
        if (intent.hasExtra(PUSH) || intent.hasExtra(MEMBER) || intent.hasExtra(GOOGLE_ID)) {
            pending.value = parseMember(intent)
            return Intent(context, ShellActivity::class.java)
        }
        val normalized = normalizeForNavigation(intent) ?: return null
        pending.value = null
        return normalized
    }

    fun normalizeForNavigation(intent: Intent?): Intent? {
        if (intent == null || intent.hasExtra(PUSH) || intent.hasExtra(MEMBER) || intent.hasExtra(GOOGLE_ID)) return null
        val link = AppLinks.parse(intent) ?: return null
        // Never forward caller-provided navigation IDs, route arguments, grants or clip data.
        return Intent(Intent.ACTION_VIEW, Uri.parse(link.appUri))
    }

    fun openIntent(context: Context, message: PushMessage): Intent = forLink(context, message.link)

    internal fun forLink(context: Context, link: AppLink): Intent =
        AppLinks.openIntent(context, link)
}
