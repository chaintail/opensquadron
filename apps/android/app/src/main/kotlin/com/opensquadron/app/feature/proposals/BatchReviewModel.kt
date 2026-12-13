package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.live.*
import opensquadron.chaincore.model.ProposalStatus

internal typealias BatchLoader = suspend (BatchBinding, Long) -> BatchRead

internal fun batchNumber(text: String, size: Long = MAX_BATCH_ITEM): Long? =
    if (text.length !in 1..10 || text.first() == '0' || text.any { it !in '0'..'9' }) null
    else text.toLongOrNull()?.takeIf { it in 1L..minOf(size, MAX_BATCH_ITEM) }

internal fun batchFirst(ordinal: Long) = ordinal - (ordinal - 1) % BATCH_WINDOW

internal fun ProposalReview.batchBinding() = BatchBinding(
    proposal, snapshot.members, snapshot.voters, snapshot.executors, snapshot.timeLockSec,
)

/** A completed request can only populate its own group under the current voter snapshot. */
internal fun BatchRead.Page.belongsTo(expected: BatchBinding, start: Long): Boolean {
    if (binding != expected || !read.match || read.endpoints != expected.proposal.read.endpoints ||
        first != start || first !in 1L..maxOf(1L, size) || batchFirst(first) != first ||
        size !in 0L..MAX_BATCH_ITEM || executed !in 0L..size ||
        items.size.toLong() != minOf(BATCH_WINDOW.toLong(), size - first + 1)
    ) return false
    val valid = when (expected.proposal.status) {
        ProposalStatus.V_approved, ProposalStatus.V_cancelled -> size == 0L || executed < size
        ProposalStatus.V_executed -> executed == size
        else -> executed == 0L
    }
    if (!valid) return false
    val rows = read.accounts.associateBy { it.address }
    val parent = expected.proposal.read
    val floor = parent.accounts.maxOfOrNull { it.slot } ?: return false
    if (!parent.match || parent.accounts.size != 3 || rows.size != read.accounts.size ||
        read.accounts.any { it.slot < floor } || parent.accounts.any { rows[it.address]?.dataHash != it.dataHash }
    ) return false
    return items.map { it.address }.distinct().size == items.size &&
        items.withIndex().all { (index, item) ->
            item.ordinal == first + index && item.address in rows && item.tableAddresses.all { it in rows }
        }
}

internal fun BatchRead.Problem.explanation(): String {
    val subject = ordinal?.let { "Item $it" } ?: "This group"
    return when (reason) {
        BatchProblem.Network -> "Both independent RPCs must confirm Solana mainnet."
        BatchProblem.Disagreement -> "The RPCs disagree. Items stay hidden until both reads match."
        BatchProblem.Changed -> "The batch, voters or an account changed. Refresh to check them together."
        BatchProblem.InvalidProgress -> "The execution count conflicts with the proposal status or batch size."
        BatchProblem.Outside -> "This item is outside the batch."
        BatchProblem.MissingItem -> "$subject is missing or closed. The other items in this group are hidden."
        BatchProblem.InvalidItem -> "$subject has invalid or incomplete data. Its group is hidden."
        BatchProblem.Lookup -> "$subject uses an address table that could not be verified."
        BatchProblem.TooLarge -> "$subject is too large to review here. No partial list is shown."
        BatchProblem.Unavailable -> "Couldn’t verify all accounts in this group. Refresh to check again."
    }
}

internal fun BatchRead.Page.itemState(ordinal: Long): String = when {
    ordinal <= executed -> "Executed"
    ordinal == nextInOrder -> "Next in order"
    binding.proposal.status == ProposalStatus.V_cancelled -> "Stopped by cancellation"
    binding.proposal.status == ProposalStatus.V_rejected -> "Rejected"
    binding.proposal.stale && binding.proposal.status != ProposalStatus.V_approved -> "Stale"
    else -> "Not executed"
}
