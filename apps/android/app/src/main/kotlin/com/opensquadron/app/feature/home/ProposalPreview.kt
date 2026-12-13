package com.opensquadron.app.feature.home

import com.opensquadron.app.data.api.PagedProposalRepository
import com.opensquadron.app.data.api.ProposalPage
import com.opensquadron.app.data.api.ProposalRepository
import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import opensquadron.chaincore.model.ProposalView

internal data class ProposalPreview(
    val result: RepositoryResult<List<ProposalView>>,
    val complete: Boolean = false,
    val throughSlot: Long,
)

/** Home reads the newest window. Even an empty window can have earlier decisions. */
internal suspend fun readProposalPreview(
    repository: ProposalRepository, identity: SquadronIdentity, endpoints: EndpointPair,
): ProposalPreview {
    if (repository !is PagedProposalRepository) return ProposalPreview(
        validateQueue(repository.list(identity.address), identity, endpoints), throughSlot = identity.slot,
    )
    return when (val read = repository.page(identity.address)) {
        is RepositoryResult.Success -> validatePreview(read.value, identity, endpoints)
        is RepositoryResult.EndpointMismatch -> ProposalPreview(read, throughSlot = identity.slot)
        is RepositoryResult.Failure -> ProposalPreview(read, throughSlot = identity.slot)
        is RepositoryResult.Unavailable -> ProposalPreview(read, throughSlot = identity.slot)
        is RepositoryResult.NotFound -> ProposalPreview(read, throughSlot = identity.slot)
    }
}

internal fun validatePreview(
    page: ProposalPage, identity: SquadronIdentity, endpoints: EndpointPair,
): ProposalPreview {
    val header = page.header
    if (header.read.endpoints != listOf(endpoints.primary, endpoints.secondary)) {
        return ProposalPreview(RepositoryResult.EndpointMismatch(header.read.copy(match = false)), throughSlot = identity.slot)
    }
    val members = header.members
    if (header.multisig != identity.address || page.upper != header.highest || header.receipt.slot < identity.slot ||
        header.threshold != identity.threshold.toLong() || header.timeLockSec != identity.timeLockSeconds ||
        members.map { it.key } != identity.members ||
        members.filter { it.vote }.map { it.key }.toSet() != identity.voters ||
        members.filter { it.execute }.map { it.key }.toSet() != identity.executors ||
        members.filter { it.initiate }.map { it.key }.toSet() != identity.initiators ||
        page.entries.any { it.stale != (it.index.value.toULong() <= header.staleThrough.value.toULong()) }) {
        return ProposalPreview(RepositoryResult.Unavailable("Proposal scope changed"), throughSlot = identity.slot)
    }
    val rows = validateQueue(RepositoryResult.Success(page.entries), identity, endpoints)
    return ProposalPreview(
        rows, complete = rows is RepositoryResult.Success && page.next == null && page.incomplete.isEmpty(),
        throughSlot = header.receipt.slot,
    )
}
