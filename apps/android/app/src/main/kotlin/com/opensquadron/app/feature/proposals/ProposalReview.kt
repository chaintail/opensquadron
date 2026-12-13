package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.intel.Checks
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
    val checks: Checks? = null,
    val readWarning: Boolean = false,
) {
    val proposal: ProposalView get() = snapshot.proposal
    /** Server evidence may add a warning to the review. It never replaces the device snapshot. */
    val projection: ProposalView get() {
        val warnings = checks?.rows.orEmpty().filter {
            it.verdict == FindingVerdict.V_stop && it.code == RiskCode.V_PRICE_TOLERANCE_EXCEEDED
        }.map { row ->
            RiskFlag(RiskCode.V_PRICE_TOLERANCE_EXCEEDED, Severity.V_danger, RiskFlagEnforcement.V_advisory,
                row.inputs.filterKeys { it in setOf("underReferencePct", "adversePct", "tolerancePct", "market", "sell", "buy") })
        }
        return proposal.copy(simulation = simulation, flags = proposal.flags + warnings)
    }
    val target: ProposalTarget get() = ProposalTarget(proposal.multisig, proposal.index)

    fun allows(action: SignFlowAction, now: Long): Boolean {
        if (proposal.kind == ProposalViewKind.V_batch) return false
        if (action == SignFlowAction.Reject || action == SignFlowAction.Cancel) return true
        if (simulation?.verdict == SimulationCheckVerdict.V_contradicted || simulation?.error != null) return false
        if (action == SignFlowAction.Approve && simulation?.verdict == SimulationCheckVerdict.V_unconfirmed) return false
        return checks?.assess(now)?.mayProceed(readWarning) != false
    }

    /** A wallet handoff repeats the reads. This is only the set of choices worth preparing. */
    fun choices(member: Address?, now: Long): List<SignFlowAction> =
        allowedActions(snapshot, member, now).filter { allows(it, now) }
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
