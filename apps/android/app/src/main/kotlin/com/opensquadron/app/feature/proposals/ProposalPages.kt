package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.api.PagedProposalRepository
import com.opensquadron.app.data.api.ProposalCursor
import com.opensquadron.app.data.api.ProposalHeader
import com.opensquadron.app.data.api.ProposalPage
import com.opensquadron.app.data.api.RepositoryResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import opensquadron.chaincore.model.U64

internal const val CHANGED_HEADER = "The squadron changed. Refresh the latest proposals to restart history."

internal data class CheckedRange(
    val header: ProposalHeader,
    val next: ProposalCursor?,
    val incomplete: List<U64>,
    val browsingEarlier: Boolean,
) {
    val partial get() = next != null || incomplete.isNotEmpty()
    val scope: String get() {
        val upper = header.highest.value
        if (upper == "0") return "No proposal indexes yet."
        val lower = (next?.next?.value?.toULong() ?: 0uL) + 1uL
        return if (lower.toString() == upper) "Checked #$upper." else "Checked #$lower through #$upper."
    }
}

private fun ProposalQueue.pageFailure(reason: String, earlier: Boolean): ProposalQueue =
    if (!earlier) failure(reason)
    else copy(warning = reason, refreshing = false, failedEarlier = true)

/** Only append adjacent ranges verified against the same header. A refresh replaces the walk. */
internal fun ProposalQueue.acceptPage(page: ProposalPage, earlier: Boolean): ProposalQueue {
    val header = page.header
    val cursor = if (earlier) range?.next else null
    if (header.multisig != multisig || page.upper != (cursor?.next ?: header.highest) ||
        (earlier && cursor == null)) return pageFailure(WRONG_PROPOSAL, earlier)
    if ((expectedEndpoints != null && expectedEndpoints != header.read.endpoints) ||
        page.entries.any { !it.hasPair() }) return pageFailure(DISAGREEMENT, earlier)
    if (cursor != null && (cursor.headerHash != header.receipt.dataHash || cursor.highest != header.highest ||
            cursor.providers != header.read.endpoints || cursor.minSlot > header.receipt.slot ||
            page.entries.any { row -> row.read.accounts.any { it.slot < cursor.minSlot } } ||
            (page.next != null && cursor.commitment != page.next.commitment))) {
        return pageFailure(CHANGED_HEADER, true)
    }
    val checked = if (earlier) range?.incomplete.orEmpty() + page.incomplete else page.incomplete
    val merged = if (earlier) proposals + page.entries else page.entries
    return copy(
        proposals = merged,
        squad = null,
        range = CheckedRange(header, page.next, checked, earlier),
        warning = null,
        failedEarlier = false,
        refreshing = false,
        legacyPartial = false,
    )
}

internal suspend fun ProposalQueue.readPage(repository: PagedProposalRepository, earlier: Boolean): ProposalQueue {
    val cursor = if (earlier) range?.next ?: return copy(refreshing = false) else null
    return try {
        val result = repository.page(multisig, cursor)
        currentCoroutineContext().ensureActive()
        when (result) {
            is RepositoryResult.Success -> acceptPage(result.value, earlier)
            is RepositoryResult.Failure -> pageFailure(
                if (result.code == "CHANGED_HEADER") CHANGED_HEADER else readError(result.code, result.message), earlier,
            )
            else -> pageFailure(result.problem() ?: UNAVAILABLE, earlier)
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        pageFailure(readError("", e.message.orEmpty()), earlier)
    }
}
