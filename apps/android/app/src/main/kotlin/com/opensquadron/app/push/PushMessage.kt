package com.opensquadron.app.push

import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.PushPayload
import opensquadron.chaincore.model.PushType
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import com.opensquadron.app.feature.links.AppLink

/** Contract wire name for a [PushType], matching `packages/contracts/schema/core/PushType.json`. */
fun PushType.wireName(): String = when (this) {
    PushType.V_proposal_new -> "proposal.new"
    PushType.V_proposal_approved -> "proposal.approved"
    PushType.V_proposal_unlocked -> "proposal.unlocked"
    PushType.V_proposal_executed -> "proposal.executed"
    PushType.V_position_health -> "position.health"
    PushType.V_agent_proposal -> "agent.proposal"
    PushType.V_policy_breach -> "policy.breach"
    PushType.V_audit_verdict -> "audit.verdict"
}

/** Parses a contract [PushType] wire string, or returns null if unknown. */
fun parsePushType(raw: String?): PushType? = when (raw) {
    "proposal.new" -> PushType.V_proposal_new
    "proposal.approved" -> PushType.V_proposal_approved
    "proposal.unlocked" -> PushType.V_proposal_unlocked
    "proposal.executed" -> PushType.V_proposal_executed
    "position.health" -> PushType.V_position_health
    "agent.proposal" -> PushType.V_agent_proposal
    "policy.breach" -> PushType.V_policy_breach
    "audit.verdict" -> PushType.V_audit_verdict
    else -> null
}

/** Default Cut 1 event subscriptions (PLAN section 2, S26). */
val CUT1_PUSH_EVENTS: List<PushType> = listOf(
    PushType.V_proposal_new,
    PushType.V_proposal_approved,
    PushType.V_proposal_unlocked,
    PushType.V_proposal_executed,
    PushType.V_position_health,
)

/**
 * Validated push message carrying the contract [PushPayload].
 *
 * Trust boundary: push title and body are convenience alerts only. Tapping a notification opens
 * the squadron or proposal in the app, which re-reads and decodes the accounts from two
 * independent RPC endpoints before anything can be signed.
 */
data class PushMessage(
    val id: String?,
    val payload: PushPayload,
    val data: Map<String, String> = emptyMap(),
) {
    val type: PushType get() = payload.type
    val multisig: Address get() = payload.multisig
    val index: U64? get() = payload.index
    val title: String get() = payload.title
    val body: String get() = payload.body

    /** Opens S10 when [index] is present, otherwise S05 for [multisig]. */
    val link: AppLink
        get() = payload.index?.let { AppLink.Proposal(payload.multisig, it) }
            ?: AppLink.Squadron(payload.multisig)

    companion object {
        const val KEY_TYPE = "type"
        const val KEY_MULTISIG = "multisig"
        const val KEY_INDEX = "index"
        const val KEY_TITLE = "title"
        const val KEY_BODY = "body"

        /**
         * Parses FCM data fields (with optional notification fallback title/body) into a
         * contract-valid [PushMessage]. Returns null if any required field is absent or invalid.
         */
        fun fromData(
            id: String?,
            data: Map<String, String>,
            fallbackTitle: String? = null,
            fallbackBody: String? = null,
        ): PushMessage? {
            val type = parsePushType(data[KEY_TYPE]) ?: return null
            val rawMultisig = data[KEY_MULTISIG] ?: return null
            val multisig = runCatching {
                Base58.address(rawMultisig)
                Address(rawMultisig)
            }.getOrNull() ?: return null

            val rawIndex = data[KEY_INDEX]?.takeIf { it.isNotBlank() }
            val index = if (rawIndex == null) {
                null
            } else {
                runCatching {
                    U64(rawIndex).also { require(rawIndex.toULongOrNull() != null) }
                }.getOrNull() ?: return null
            }

            val title = (fallbackTitle ?: data[KEY_TITLE])?.trim().orEmpty()
            val body = (fallbackBody ?: data[KEY_BODY])?.trim().orEmpty()
            if (title.isEmpty() && body.isEmpty()) return null

            val payload = PushPayload(
                type = type,
                multisig = multisig,
                index = index,
                title = title,
                body = body,
            )
            return PushMessage(id = id, payload = payload, data = data)
        }

        /** Parses and schema-validates a JSON [PushPayload] string. */
        fun fromJson(id: String?, rawJson: String): PushMessage? = runCatching {
            val payload = ContractJson.decode<PushPayload>("PushPayload", rawJson)
            Base58.address(payload.multisig.value)
            payload.index?.let { require(it.value.toULongOrNull() != null) }
            if (payload.title.isBlank() && payload.body.isBlank()) return null
            PushMessage(id = id, payload = payload)
        }.getOrNull()
    }
}
