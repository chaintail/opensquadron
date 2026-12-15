package com.opensquadron.app.feature.home

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.live.LiveRepositories
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.squadrons.SquadronIdentity
import com.opensquadron.app.ui.kit.Fmt
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Finding
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalView
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ReadingExact
import opensquadron.chaincore.model.Source
import opensquadron.chaincore.model.SquadronOverview
import opensquadron.chaincore.model.ValuedBalance

internal data class TreasuryReads(
    val proposals: RepositoryResult<List<ProposalView>>? = null,
    val chainTimeMs: Long? = null,
    val clockMismatch: Boolean = false,
    val overview: RepositoryResult<SquadronOverview>? = null,
    val positions: RepositoryResult<List<PerpPosition>>? = null,
    val positionsAt: Long? = null,
    val health: RepositoryResult<List<Finding>>? = null,
    val healthAt: Long? = null,
    val queueComplete: Boolean = false,
    val solPrice: ReadingExact? = null,
) {
    val stopped get() = clockMismatch || proposals is RepositoryResult.EndpointMismatch ||
        overview is RepositoryResult.EndpointMismatch || positions is RepositoryResult.EndpointMismatch ||
        health is RepositoryResult.EndpointMismatch
    val projection get() = (overview as? RepositoryResult.Success)?.value
    val queue get() = (proposals as? RepositoryResult.Success)?.value
}

internal fun validateQueue(
    result: RepositoryResult<List<ProposalView>>,
    identity: SquadronIdentity,
    endpoints: EndpointPair,
): RepositoryResult<List<ProposalView>> {
    if (result !is RepositoryResult.Success) return result
    val expected = listOf(endpoints.primary, endpoints.secondary)
    for (proposal in result.value) {
        if (!proposal.read.match || proposal.read.endpoints != expected) {
            return RepositoryResult.EndpointMismatch(proposal.read.copy(match = false))
        }
        if (proposal.multisig != identity.address || proposal.threshold != identity.threshold.toLong() ||
            proposal.read.accounts.none { it.address == identity.address && it.slot >= identity.slot } ||
            proposal.read.accounts.none { it.address == proposal.pdas.proposal }
        ) return RepositoryResult.Unavailable("Proposal scope changed")
    }
    return result
}

/** Reject foreign or forged vault identities even on the optional projection path. */
internal fun validateOverview(
    result: RepositoryResult<SquadronOverview>,
    identity: SquadronIdentity,
): RepositoryResult<SquadronOverview> {
    if (result !is RepositoryResult.Success) return result
    val model = result.value
    val indexes = model.snapshot.vaults.map { it.index }
    val valid = model.snapshot.multisig == identity.address && model.observedAt > 0 &&
        indexes.distinct().size == indexes.size &&
        model.snapshot.vaults.all { it.index in 0L..255L && it.address == vaultAddress(identity.address, it.index.toInt()) } &&
        model.balances.all { balance ->
            model.snapshot.vaults.any { it.index == balance.vaultIndex && it.address == balance.owner }
        }
    return if (valid) result else RepositoryResult.Unavailable("Portfolio scope changed")
}

internal fun knownVaults(reads: TreasuryReads, selected: Int?, remembered: Set<Int> = emptySet()): List<Int> = buildSet {
    add(0)
    addAll(remembered.filter { it in 0..255 })
    selected?.let { add(it) }
    reads.projection?.snapshot?.vaults?.forEach { add(it.index.toInt()) }
    reads.queue?.forEach { p -> p.vaultIndex?.takeIf { it in 0L..255L }?.let { add(it.toInt()) } }
}.sorted()

internal enum class Attention { Vote, Cancel, Execute, Waiting, Voted, Watch }

internal fun attention(
    proposal: ProposalView,
    identity: SquadronIdentity,
    member: Address?,
    chainTimeMs: Long?,
): Attention {
    if (member == null || proposal.multisig != identity.address || !proposal.read.match) return Attention.Watch
    return when {
        proposal.kind == ProposalViewKind.V_batch -> Attention.Watch
        proposal.status == ProposalStatus.V_approved && member in identity.voters && member !in proposal.cancelled &&
            proposal.cancelled.any { it in identity.members } -> Attention.Cancel
        proposal.status == ProposalStatus.V_active && !proposal.stale && member in identity.voters ->
            if (member in proposal.approved || member in proposal.rejected || member in proposal.cancelled) Attention.Voted
            else Attention.Vote
        proposal.status == ProposalStatus.V_approved && member in identity.executors &&
            !SignRules.hasIncompleteDecode(proposal) && (proposal.kind == ProposalViewKind.V_vault ||
                (proposal.kind == ProposalViewKind.V_config && !proposal.stale)) ->
            if (chainTimeMs != null && proposal.executableAt?.let { it <= chainTimeMs } == true) Attention.Execute
            else Attention.Waiting
        else -> Attention.Watch
    }
}

internal fun actionable(
    reads: TreasuryReads,
    identity: SquadronIdentity,
    member: Address?,
    selected: Int?,
): List<Pair<ProposalView, Attention>> = reads.queue.orEmpty()
    .filter { selected == null || it.vaultIndex == null || it.vaultIndex == selected.toLong() }
    .map { it to attention(it, identity, member, reads.chainTimeMs) }
    .filter { (view, priority) -> LiveRepositories.isPendingProposal(view) || priority == Attention.Cancel }
    .sortedBy { it.second.ordinal }

internal fun ReadingExact.freshForMs() = when (source) {
    Source.V_coingecko, Source.V_cmc -> 300_000L
    else -> 60_000L
}

internal fun ReadingExact.isOld(now: Long): Boolean {
    val at = sourceAt ?: observedAt
    return stale || at !in 1..now || now - at > freshForMs()
}

internal fun Holding.projection(model: SquadronOverview?): ValuedBalance? =
    if (!canonicalUnit) null else model?.balances?.singleOrNull {
        it.holder.value == "vault" && it.vaultIndex == vault.toLong() && it.asset.mint.value == mint &&
            it.amount.value == raw && it.asset.decimals == decimals.toLong() &&
            it.price?.let { price -> Fmt.compareExact(price.value.value, "0") > 0 } == true
    }

internal fun Holding.usd(model: SquadronOverview?, now: Long): String? {
    val row = projection(model) ?: return null
    if (model == null || model.observedAt !in 1..now || now - model.observedAt > 300_000L || row.price?.isOld(now) != false) return null
    return row.valueUsd?.value?.takeIf { Fmt.compareExact(it, "0") >= 0 }
}

internal fun SquadronOverview.isOld(now: Long) =
    observedAt !in 1..now || now - observedAt > 300_000L || balances.any { it.price?.isOld(now) != false }

/** A projection can include venue equity. Reconcile every spot row before showing a total. */
internal fun SquadronOverview.reconciles(items: List<Holding>, now: Long): Boolean {
    if (isOld(now)) return false
    val spot = balances.filter { it.holder.value == "vault" && it.amount.value != "0" }
    val nonzero = items.filter { it.raw != "0" }
    return nonzero.size == spot.size && nonzero.all { it.usd(this, now) != null }
}
