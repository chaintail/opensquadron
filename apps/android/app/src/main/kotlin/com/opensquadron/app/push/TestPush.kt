package com.opensquadron.app.push

import android.content.Context
import android.content.Intent
import com.opensquadron.app.BuildConfig
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.PushPayload
import opensquadron.chaincore.model.PushType
import opensquadron.chaincore.model.U64
import com.opensquadron.app.data.api.DataRepositories
import com.opensquadron.app.data.api.RepositoryResult

/**
 * Debug-only helper to construct and post a local test push for any squadron proposal so S10
 * deep-link routing can be exercised without Firebase or `google-services.json`.
 *
 * Wording matches `packages/decode/src/words/wording.json` (`push.*`). No fixture addresses or
 * memos live here; callers pass the multisig and index loaded from [DataRepositories].
 */
object TestPush {
    /** Builds a contract-valid [PushMessage] for [multisig] and proposal [index]. */
    fun messageForProposal(
        multisig: Address,
        index: U64,
        type: PushType = PushType.V_proposal_new,
        id: String = "test-${multisig.value}-${index.value}",
    ): PushMessage {
        val (title, body) = wordingFor(type, index)
        val payload = PushPayload(
            type = type,
            multisig = multisig,
            index = index,
            title = title,
            body = body,
        )
        return PushMessage(
            id = id,
            payload = payload,
            data = mapOf(
                PushMessage.KEY_TYPE to type.wireName(),
                PushMessage.KEY_MULTISIG to multisig.value,
                PushMessage.KEY_INDEX to index.value,
                PushMessage.KEY_TITLE to title,
                PushMessage.KEY_BODY to body,
            ),
        )
    }

    /**
     * Loads the proposal from [repositories] and builds its [PushMessage], preserving
     * [RepositoryResult.NotFound], [RepositoryResult.EndpointMismatch], and failure results.
     */
    suspend fun messageFromRepository(
        repositories: DataRepositories,
        multisig: Address,
        index: U64,
        type: PushType = PushType.V_proposal_new,
    ): RepositoryResult<PushMessage> = when (val result = repositories.proposals.get(multisig, index)) {
        is RepositoryResult.Success -> RepositoryResult.Success(
            messageForProposal(
                multisig = result.value.multisig,
                index = result.value.index,
                type = type,
            ),
        )
        is RepositoryResult.EndpointMismatch -> result
        is RepositoryResult.NotFound -> result
        is RepositoryResult.Unavailable -> result
        is RepositoryResult.Failure -> result
    }

    /** Builds the S10-targeting intent that tapping the test push fires (`opensquadron://s/<multisig>/p/<index>`). */
    fun openProposalIntent(
        context: Context,
        multisig: Address,
        index: U64,
        type: PushType = PushType.V_proposal_new,
    ): Intent = PushIntents.openIntent(context, messageForProposal(multisig, index, type))

    /**
     * Posts a local test notification in debug builds only. Returns false in release builds or
     * when notification permissions are denied.
     */
    fun post(context: Context, message: PushMessage): Boolean {
        if (!BuildConfig.DEBUG) return false
        return PushNotifier(context).showLocal(message)
    }

    /** Posts a local test notification for `(multisig, index)` in debug builds only. */
    fun postProposal(
        context: Context,
        multisig: Address,
        index: U64,
        type: PushType = PushType.V_proposal_new,
    ): Boolean = post(context, messageForProposal(multisig, index, type))

    private fun wordingFor(type: PushType, index: U64): Pair<String, String> = when (type) {
        PushType.V_proposal_new ->
            "New proposal to vote on" to "Proposal #${index.value}\nOpen it to read what it does."
        PushType.V_proposal_approved ->
            "A proposal has enough approvals" to "Proposal #${index.value}\nIt can run once any wait before running is over."
        PushType.V_proposal_unlocked ->
            "A proposal can run now" to "Proposal #${index.value}\nThe wait is over. Open it to run it."
        PushType.V_proposal_executed ->
            "A proposal has run" to "Proposal #${index.value}\nIt went through on chain."
        PushType.V_position_health ->
            "A position is getting risky" to "Proposal #${index.value}\nIts safety margin is low. Open it to review."
        PushType.V_agent_proposal ->
            "Your agent made a proposal" to "Proposal #${index.value}\nRead it before you vote."
        PushType.V_policy_breach ->
            "A rule you set was broken" to "Proposal #${index.value}\nOpen the squadron to see which rule."
        PushType.V_audit_verdict ->
            "A proposal check has finished" to "Proposal #${index.value}\nOpen it to read the result."
    }
}
