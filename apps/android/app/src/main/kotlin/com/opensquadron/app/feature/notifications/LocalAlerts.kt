package com.opensquadron.app.feature.notifications

import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationManagerCompat
import com.opensquadron.app.push.PushMessage
import com.opensquadron.app.push.PushNotifier
import com.opensquadron.app.ui.kit.Fmt
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.PushPayload
import opensquadron.chaincore.model.PushType

internal enum class AlertEvent(val label: String, val type: PushType, val tag: String) {
    New("New proposal", PushType.V_proposal_new, "new"),
    Approval("Approval", PushType.V_proposal_approved, "approval"),
    Executed("Executed", PushType.V_proposal_executed, "executed"),
}

internal data class Observation(val index: ULong, val approvals: Int, val status: ProposalStatus) {
    fun encode() = "$index/${approvals}/${status.name}"

    companion object {
        fun parse(encoded: String): Observation? = runCatching {
            val (index, approvals, status) = encoded.split('/')
            Observation(index.toULong(), approvals.toInt(), ProposalStatus.valueOf(status))
        }.getOrNull()
    }
}

internal fun changes(before: List<Observation>?, now: List<Observation>): Set<AlertEvent> {
    if (before == null) return emptySet()
    val previous = before.associateBy { it.index }
    val highest = previous.keys.maxOrNull() ?: 0uL
    return buildSet {
        for (next in now) {
            val old = previous[next.index]
            if (old == null) {
                if (next.index > highest) add(AlertEvent.New)
                continue
            }
            if (next.approvals > old.approvals) add(AlertEvent.Approval)
            if (next.status == ProposalStatus.V_executed && old.status != next.status) add(AlertEvent.Executed)
        }
    }
}

/** Opt-in, on-device comparisons of successful proposal refreshes. No remote token or background poll. */
internal class LocalAlerts(private val context: Context) {
    private val prefs = context.getSharedPreferences("local-proposal-alerts", Context.MODE_PRIVATE)
    private val notifier = PushNotifier(context)
    val enabled get() = prefs.getBoolean("enabled", false)
    val allowed get() = NotificationManagerCompat.from(context).areNotificationsEnabled() &&
        context.getSystemService(NotificationManager::class.java)
            ?.getNotificationChannel(PushNotifier.CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE

    val events get() = AlertEvent.entries.filter { prefs.getBoolean(it.tag, true) }.toSet()

    fun enable(on: Boolean) {
        if (on) {
            notifier.createChannel()
            if (!allowed) return
        } else {
            notifier.cancelShown()
        }
        val edit = prefs.edit().putBoolean("enabled", on)
        prefs.all.keys.filter { it.startsWith("history/") }.forEach { edit.remove(it) }
        edit.apply()
    }

    fun set(event: AlertEvent, on: Boolean) {
        prefs.edit().putBoolean(event.tag, on).apply()
    }

    fun clear(address: Address) {
        prefs.edit().remove("history/${address.value}").remove("history/slot/${address.value}").apply()
    }

    fun test(address: Address): Boolean = enabled && allowed && notifier.showLocal(
        PushMessage("local-alert-test", PushPayload(
            type = PushType.V_proposal_new, multisig = address,
            title = "OpenSquadron test", body = "Local notifications work on this phone.",
        )),
    )

    fun refresh(address: Address, proposals: List<ProposalView>, slot: Long) {
        if (!enabled || !allowed || proposals.any { it.multisig != address || !it.read.match }) return
        val key = "history/${address.value}"
        val slotKey = "history/slot/${address.value}"
        if (slot < prefs.getLong(slotKey, 0)) return
        val previous = prefs.getStringSet(key, null)?.mapNotNull(Observation::parse)
        val current = proposals.map { Observation(it.index.value.toULong(), it.approved.size, it.status) }
        prefs.edit().putStringSet(key, current.map { it.encode() }.toSet()).putLong(slotKey, slot).apply()
        val updates = changes(previous, current).intersect(events)
        if (updates.isEmpty()) return
        val payload = PushPayload(
            type = updates.first().type,
            multisig = address,
            title = "Updates for ${Fmt.shortKey(address.value)}",
            body = updates.joinToString(" · ") { it.label },
        )
        notifier.showLocal(PushMessage("local/${address.value}", payload))
    }
}
