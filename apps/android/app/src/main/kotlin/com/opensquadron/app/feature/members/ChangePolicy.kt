package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.assets.decodeDecimals
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.UNSUPPORTED_TOKEN
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.parseRecipient
import com.opensquadron.app.ui.kit.Fmt
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredMember
import opensquadron.chaincore.accounts.StoredPermissions
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.tx.create.ConfigBuilder
import opensquadron.chaincore.tx.create.ConfigProposal
import opensquadron.chaincore.tx.create.GovernancePda

internal const val NATIVE = Programs.SYSTEM
internal const val USD_COIN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
internal const val HUMAN_ONLY = "Confirm the signing addresses belong to people before granting these permissions."

internal fun parseSigner(value: String): Address? = parseRecipient(value)?.takeIf {
    Pda.isOnCurve(Base58.address(it.value))
}

internal fun roleText(mask: Int): String = buildList {
    if (mask and 1 != 0) add("Propose")
    if (mask and 2 != 0) add("Vote")
    if (mask and 4 != 0) add("Execute")
}.joinToString(" · ").ifEmpty { "No permissions" }

internal fun durationLabel(seconds: Long): String = when {
    seconds == 0L -> "No delay"
    seconds % 86_400L == 0L -> "${seconds / 86_400L}d"
    seconds % 3_600L == 0L -> "${seconds / 3_600L}h"
    seconds % 60L == 0L -> "${seconds / 60L} min"
    else -> "$seconds s"
}

internal fun parseDelay(text: String): Long {
    val seconds = text.toLongOrNull()
    ensureTransfer(seconds != null && seconds.toString() == text && seconds in 0..ConfigBuilder.MAX_LOCK_SECONDS,
        "Use whole seconds from 0 to 7,776,000 (90 days).")
    return seconds!!
}

internal fun periodLabel(period: Int) = when (period) {
    0 -> "One time"
    1 -> "24 hours"
    2 -> "7 days"
    3 -> "30 days"
    else -> throw SendStop(CHANGED)
}

internal data class LimitPrecision(val mint: String, val decimals: Int, val program: String) {
    fun format(raw: String) = Fmt.rawToExact(raw, decimals) + when (mint) {
        NATIVE -> " SOL"
        USD_COIN -> " USDC"
        else -> " tokens"
    }
    companion object { val Sol = LimitPrecision(NATIVE, 9, Programs.SYSTEM) }
}

internal fun mintPrecision(mint: String, info: AccountInfo?): LimitPrecision {
    ensureTransfer(info != null && info.address.value == mint && info.bytes().size == 82 &&
        info.owner.value in setOf(Programs.TOKEN, Programs.TOKEN_2022), UNSUPPORTED_TOKEN)
    val program = info!!.owner.value
    val decimals = decodeDecimals(info, program)
    ensureTransfer(mint != USD_COIN || (program == Programs.TOKEN && decimals == 6), CHANGED)
    return LimitPrecision(mint, decimals, program)
}

internal data class ChangeRequest(
    val action: StoredConfigAction,
    val replacePermissions: Boolean = false,
    val precision: LimitPrecision? = null,
    val confirmedHuman: Boolean = false,
) {
    val dependsOnLimits get() = replacePermissions || action is StoredConfigAction.RemoveMember ||
        action is StoredConfigAction.AddSpendingLimit || action is StoredConfigAction.RemoveSpendingLimit

    fun build(snapshot: GovernanceSnapshot, creator: Address): ConfigProposal {
        val roster = snapshot.roster
        ensureTransfer(!roster.controlled, AUTHORITY)
        ensureTransfer(roster.canPropose(creator), NOT_PROPOSER)
        val id = snapshot.address.value
        val actions = mutableListOf<StoredConfigAction>()
        val members = roster.members.toMutableList()
        val limits = if (dependsOnLimits) snapshot.limits?.entries ?: throw SendStop(NO_LIMITS_READ) else emptyList()
        var leaving: String? = null
        var threshold = roster.threshold
        when (action) {
            is StoredConfigAction.AddMember -> {
                val target = action.newMember
                ensureTransfer(target.permissions.mask in 1..7, "Choose at least one permission.")
                ensureTransfer(parseSigner(target.key) != null && target.key != id, "Use a wallet’s signing address.")
                val existing = members.singleOrNull { it.key == target.key }
                if (replacePermissions) {
                    ensureTransfer(existing != null && target != existing, "Choose a different set of permissions.")
                    members.removeAll { it.key == target.key }
                    actions += StoredConfigAction.RemoveMember(target.key)
                    leaving = target.key
                } else ensureTransfer(existing == null, "This address is already a member.")
                if (target.canVote || target.canExecute) ensureTransfer(confirmedHuman, HUMAN_ONLY)
                members += target
            }
            is StoredConfigAction.RemoveMember -> {
                ensureTransfer(members.removeAll { it.key == action.oldMember }, CHANGED)
                leaving = action.oldMember
            }
            is StoredConfigAction.ChangeThreshold -> {
                threshold = action.newThreshold
                ensureTransfer(threshold != roster.threshold, "Choose a different threshold.")
            }
            is StoredConfigAction.SetTimeLock -> {
                ensureTransfer(action.newTimeLock in 0..ConfigBuilder.MAX_LOCK_SECONDS &&
                    action.newTimeLock != roster.timeLock, "Choose a different delay up to 90 days.")
            }
            is StoredConfigAction.SetRentCollector -> {
                val next = action.newRentCollector
                ensureTransfer(next != roster.rentCollector, "Choose a different rent collector.")
                ensureTransfer(next == null || (parseRecipient(next)?.value == next && next != id),
                    "Use a valid wallet or vault for account rent.")
            }
            is StoredConfigAction.AddSpendingLimit -> {
                val limitAddress = GovernancePda.spendingLimit(id, action.createKey).pubkey
                ensureTransfer(limits.none { it.address == limitAddress } && action.vaultIndex in 0..255 &&
                    action.period in 0..3 && precision?.mint == action.mint, CHANGED)
                ensureTransfer(action.members.isNotEmpty() && action.members.distinct() == action.members &&
                    action.members.all { selected -> members.any { it.key == selected } && parseSigner(selected) != null },
                    "Choose current members with signing wallets.")
                ensureTransfer(confirmedHuman, HUMAN_ONLY)
                ensureTransfer(action.destinations.distinct() == action.destinations && action.destinations.all {
                    parseRecipient(it)?.value == it && it != id && it != limitAddress && it != action.mint
                }, "Use distinct recipient addresses.")
                ensureTransfer(action.amount.matches(Regex("[1-9][0-9]{0,19}")) &&
                    action.amount.toBigInteger().bitLength() <= 64, "Enter an exact positive spending cap.")
            }
            is StoredConfigAction.RemoveSpendingLimit ->
                ensureTransfer(limits.any { it.address == action.spendingLimit }, CHANGED)
        }
        ensureTransfer(members.any { it.canInitiate } && members.any { it.canExecute },
            "Keep at least one proposer and one executor.")
        ensureTransfer(threshold in 1..members.count { it.canVote },
            "The threshold must be reachable by the remaining voters. Propose a lower threshold first.")
        actions += action
        if (leaving != null) {
            // Removing then re-adding a key also revokes every allowance that names it.
            limits.filter { leaving in it.data.members }.sortedBy { it.address }.forEach {
                actions += StoredConfigAction.RemoveSpendingLimit(it.address)
            }
        }
        val next = snapshot.nextIndex ?: throw SendStop("This squadron has no remaining transaction numbers.")
        return try {
            ConfigProposal(id, next, creator.value, actions)
        } catch (_: IllegalArgumentException) {
            throw SendStop("This change and all its removals must fit in one proposal. Review spending limits first.")
        }
    }
}

internal fun addMember(key: String, mask: Int) =
    StoredConfigAction.AddMember(StoredMember(key, StoredPermissions(mask)))
