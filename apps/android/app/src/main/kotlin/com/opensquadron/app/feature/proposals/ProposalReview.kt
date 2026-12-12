package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.SignChainGateway
import com.opensquadron.app.feature.sign.SignFlowAction
import com.opensquadron.app.feature.sign.SignReadResult
import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import kotlinx.coroutines.CancellationException
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.wire.SquadsPda

internal sealed interface DetailRead {
    data class Problem(val message: String) : DetailRead
    data class Ready(val review: ProposalReview) : DetailRead
}

internal data class ProposalReview(
    val snapshot: VerifiedProposalSnapshot,
    val instructions: List<Ix>,
    val simulation: SimulationCheck?,
) {
    val proposal: ProposalView get() = snapshot.proposal
    val projection: ProposalView get() = proposal.copy(simulation = simulation)
    val target: ProposalTarget get() = ProposalTarget(proposal.multisig, proposal.index)

    /** A wallet handoff repeats the reads. This is only the set of choices worth preparing. */
    fun choices(member: Address?, now: Long): List<SignFlowAction> =
        allowedActions(snapshot, member, now).filter { action ->
            action != SignFlowAction.Approve || simulation?.verdict != SimulationCheckVerdict.V_unconfirmed
        }
}

internal suspend fun loadReview(
    target: ProposalTarget,
    endpoints: EndpointPair,
    gateway: SignChainGateway,
    simulate: suspend (VerifiedProposalSnapshot, List<Ix>) -> SimulationCheck,
): DetailRead {
    try {
        val verified = when (val result = gateway.readVerifiedProposal(target.multisig, target.index)) {
            is SignReadResult.EndpointMismatch -> return DetailRead.Problem(DISAGREEMENT)
            is SignReadResult.NotFound -> return DetailRead.Problem("Proposal not found. Check the link and squadron.")
            is SignReadResult.Failure -> return DetailRead.Problem(readError(result.code, result.message))
            is SignReadResult.Success -> result.snapshot
        }
        val view = verified.proposal
        if (!target.matches(view) ||
            SquadsPda.transaction(target.multisig.value, target.index.value).pubkey != view.pdas.transaction.value ||
            SquadsPda.proposal(target.multisig.value, target.index.value).pubkey != view.pdas.proposal.value
        ) return DetailRead.Problem(WRONG_PROPOSAL)
        if (endpoints.problem() != null || !view.hasPair() ||
            view.read.endpoints != listOf(endpoints.primary, endpoints.secondary)
        ) return DetailRead.Problem(DISAGREEMENT)
        val instructions = if (view.kind == ProposalViewKind.V_vault) {
            StoredMessages.decompile(verified.payload, verified.lookupTables, StoredMessages.Encoding.COMPACT)
        } else emptyList()
        val simulation = if (view.status == ProposalStatus.V_active && view.isOpen() && instructions.isNotEmpty()) {
            simulate(verified, instructions)
        } else view.simulation
        return DetailRead.Ready(ProposalReview(verified, instructions, simulation))
    } catch (e: CancellationException) {
        throw e
    } catch (_: VerificationMismatchException) {
        return DetailRead.Problem(DISAGREEMENT)
    } catch (e: Exception) {
        return DetailRead.Problem(readError("", e.message.orEmpty()))
    }
}
