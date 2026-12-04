package com.opensquadron.app.feature.links

import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.model.VerifiedRead
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.api.RepositoryResult

/** Outcome of loading the read-path record targeted by an [AppLink]. */
sealed interface ResolvedLink {
    val link: AppLink

    /** Read projection for S05. Never authorizes signing on its own. */
    data class SquadronReady(
        override val link: AppLink.Squadron,
        val snapshot: SquadronSnapshot,
    ) : ResolvedLink

    /** Read projection for S10. Signing must still run a fresh two-endpoint check on device. */
    data class ProposalReady(
        override val link: AppLink.Proposal,
        val proposal: ProposalView,
    ) : ResolvedLink

    /** Signing-path endpoint disagreement preserved as an un-acknowledgeable Stop. */
    data class EndpointMismatch(
        override val link: AppLink,
        val read: VerifiedRead,
    ) : ResolvedLink

    data class NotFound(
        override val link: AppLink,
        val resource: String,
    ) : ResolvedLink

    data class Unavailable(
        override val link: AppLink,
        val resource: String,
    ) : ResolvedLink

    data class Failure(
        override val link: AppLink,
        val code: String,
        val message: String,
    ) : ResolvedLink
}

/**
 * Resolves a parsed [AppLink] through [DataRepositories] so callers can open S05 or S10 with
 * typed state and preserve [RepositoryResult.EndpointMismatch] Stops untouched.
 */
class LinkResolver(private val repositories: DataRepositories) {
    suspend fun resolve(link: AppLink): ResolvedLink = when (link) {
        is AppLink.Squadron -> when (val result = repositories.squadrons.snapshot(link.multisig)) {
            is RepositoryResult.Success -> ResolvedLink.SquadronReady(link, result.value)
            is RepositoryResult.EndpointMismatch -> ResolvedLink.EndpointMismatch(link, result.read)
            is RepositoryResult.NotFound -> ResolvedLink.NotFound(link, result.resource)
            is RepositoryResult.Unavailable -> ResolvedLink.Unavailable(link, result.resource)
            is RepositoryResult.Failure -> ResolvedLink.Failure(link, result.code, result.message)
        }
        is AppLink.Proposal -> when (val result = repositories.proposals.get(link.multisig, link.index)) {
            is RepositoryResult.Success -> ResolvedLink.ProposalReady(link, result.value)
            is RepositoryResult.EndpointMismatch -> ResolvedLink.EndpointMismatch(link, result.read)
            is RepositoryResult.NotFound -> ResolvedLink.NotFound(link, result.resource)
            is RepositoryResult.Unavailable -> ResolvedLink.Unavailable(link, result.resource)
            is RepositoryResult.Failure -> ResolvedLink.Failure(link, result.code, result.message)
        }
    }
}
