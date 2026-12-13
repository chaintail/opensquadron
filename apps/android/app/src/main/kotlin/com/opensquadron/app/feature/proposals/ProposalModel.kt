package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.api.PagedProposalRepository
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.sign.SignFlowAction
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import opensquadron.chaincore.model.*

internal const val DISAGREEMENT = "The RPC endpoints disagree. Signing is blocked."
internal const val UNAVAILABLE = "Couldn’t verify proposals. Check your connection and try again."
internal const val RATE_LIMIT = "An RPC is rate limiting requests. Wait a moment or change endpoints in Settings."
internal const val WRONG_PROPOSAL = "This proposal doesn’t match the squadron or number in the link."

/** Both fields are mandatory. A bare index must never resolve against the last open squadron. */
internal data class ProposalTarget(val multisig: Address, val index: U64) {
    val route get() = "proposal/${multisig.value}/${index.value}"
    fun matches(view: ProposalView) = view.multisig == multisig && view.index == index

    companion object {
        fun parse(address: String?, number: String?): ProposalTarget? {
            val multisig = address?.let(AppLinks::parseAddress) ?: return null
            val index = number?.takeIf { it.isNotEmpty() && it[0] in '1'..'9' }?.let(AppLinks::parseIndex) ?: return null
            return ProposalTarget(multisig, index)
        }
    }
}

internal enum class QueueTab(val label: String) { Mine("Needs you"), Active("Active"), History("History") }

internal fun ProposalView.isOpen(): Boolean = when (status) {
    ProposalStatus.V_draft, ProposalStatus.V_active -> !stale
    // Approved vault and batch transactions survive a settings change. Batch is read-only here.
    ProposalStatus.V_approved -> !stale || kind != ProposalViewKind.V_config
    else -> false
}

internal fun ProposalView.requestLabel(member: Member?, now: Long, roster: List<Member>? = null): String? {
    if (member == null || kind == ProposalViewKind.V_batch || !hasPair()) return null
    if (!isOpen() && status != ProposalStatus.V_approved) return null
    return when {
        status == ProposalStatus.V_active && member.vote && member.key !in approved &&
            member.key !in rejected -> "Your vote"
        status != ProposalStatus.V_approved -> null
        member.vote && member.key !in cancelled &&
            cancelled.any { key -> roster == null || roster.any { it.key == key } } -> "Review cancellation"
        isOpen() && member.execute && !SignRules.hasIncompleteDecode(this) &&
            executableAt?.let { it <= now } == true -> "Check execution"
        else -> null
    }
}

internal data class ProposalQueue(
    val multisig: Address,
    val owner: Address?,
    val proposals: List<ProposalView> = emptyList(),
    val squad: SquadronSnapshot? = null,
    val warning: String? = null,
    val refreshing: Boolean = true,
    val expectedEndpoints: List<String>? = null,
    val range: CheckedRange? = null,
    val failedEarlier: Boolean = false,
    val legacyPartial: Boolean = false,
) {
    val roster get() = range?.header?.members ?: squad?.members
    val member get() = roster?.firstOrNull { it.key == owner }
    val partial get() = legacyPartial || range?.partial == true
    val canLoadEarlier get() = range?.next != null && warning != CHANGED_HEADER && warning != WRONG_PROPOSAL &&
        (warning == null || failedEarlier)
    val showMine get() = member?.run { vote || execute } == true
    fun rows(tab: QueueTab, now: Long) = proposals.filter {
        when (tab) {
            QueueTab.Mine -> it.requestLabel(member, now, roster) != null
            QueueTab.Active -> it.isOpen()
            QueueTab.History -> !it.isOpen()
        }
    }

    fun failure(message: String): ProposalQueue =
        if (message == DISAGREEMENT || message == WRONG_PROPOSAL) {
            ProposalQueue(multisig, owner, warning = message, refreshing = false, expectedEndpoints = expectedEndpoints)
        } else copy(warning = message, refreshing = false, failedEarlier = false)
}

internal fun readError(code: String, detail: String = ""): String = when {
    code.contains("429") || code.contains("RATE_LIMIT", true) || detail.contains("429") ||
        detail.contains("too many requests", true) -> RATE_LIMIT
    code.contains("MISMATCH") -> DISAGREEMENT
    else -> UNAVAILABLE
}

internal fun RepositoryResult<*>.problem(): String? = when (this) {
    is RepositoryResult.Success -> null
    is RepositoryResult.NotFound -> "This squadron or proposal is no longer available."
    is RepositoryResult.EndpointMismatch -> DISAGREEMENT
    is RepositoryResult.Unavailable -> UNAVAILABLE
    is RepositoryResult.Failure -> readError(code, message)
}

internal fun ProposalView.hasPair() = read.match && read.endpoints.size == 2 &&
    read.endpoints.distinct().size == 2 && flags.none { it.code == RiskCode.V_ENDPOINT_MISMATCH }

/** The list is for discovery. Detail and the signer each use a new on-device verification. */
internal suspend fun loadQueue(
    previous: ProposalQueue, repositories: DataRepositories, earlier: Boolean = false,
): ProposalQueue = try {
    val repository = repositories.proposals
    if (repository is PagedProposalRepository) previous.readPage(repository, earlier)
    else coroutineScope {
        val permissions = async { repositories.squadrons.snapshot(previous.multisig) }
        val result = repositories.proposals.list(previous.multisig)
        previous.resolve(permissions.await(), result).copy(legacyPartial = true)
    }
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    previous.failure(readError("", e.message.orEmpty()))
}

internal fun allowedActions(snapshot: VerifiedProposalSnapshot, member: Address?, now: Long): List<SignFlowAction> {
    if (member == null || !snapshot.proposal.hasPair()) return emptyList()
    // Approved stale settings cannot run, but the program still accepts cancellation ballots.
    if (!snapshot.proposal.isOpen() && snapshot.proposal.status != ProposalStatus.V_approved) return emptyList()
    return listOf(SignFlowAction.Reject, SignFlowAction.Approve, SignFlowAction.Cancel, SignFlowAction.Execute)
        .filter { SignRules.blockFor(it, snapshot, member, now) == null }
}

internal fun ProposalQueue.resolve(
    snapshot: RepositoryResult<SquadronSnapshot>, result: RepositoryResult<List<ProposalView>>,
): ProposalQueue {
    val squad = (snapshot as? RepositoryResult.Success<SquadronSnapshot>)?.value
    val rows = (result as? RepositoryResult.Success<List<ProposalView>>)?.value
    return when {
        result is RepositoryResult.EndpointMismatch || snapshot is RepositoryResult.EndpointMismatch ||
            rows?.any { !it.hasPair() } == true -> failure(DISAGREEMENT)
        squad != null && squad.multisig != multisig -> failure(WRONG_PROPOSAL)
        rows == null -> failure(result.problem() ?: UNAVAILABLE)
        rows.any { it.multisig != multisig } || rows.distinctBy { it.index }.size != rows.size ->
            failure(WRONG_PROPOSAL)
        else -> copy(
            proposals = rows.sortedWith(compareByDescending<ProposalView> { it.statusAt }.thenByDescending { it.index.value.toULong() }),
            squad = squad,
            range = null,
            failedEarlier = false,
            warning = snapshot.problem(),
            refreshing = false,
        )
    }
}
