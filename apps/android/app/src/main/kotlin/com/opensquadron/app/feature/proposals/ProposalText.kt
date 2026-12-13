package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.sign.paymentReview
import com.opensquadron.app.feature.sign.paymentUnit
import com.opensquadron.app.ui.kit.Fmt
import opensquadron.chaincore.model.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

internal fun ProposalView.kindLabel(): String = when (kind) {
    ProposalViewKind.V_config -> "Settings"
    ProposalViewKind.V_batch -> "Batch"
    ProposalViewKind.V_vault -> if ((paymentReview(actions)?.otherActions ?: 0) > 0) "Mixed actions"
    else when (SignRules.mainAction(actions)) {
        is DecodedActionTransfer -> "Send"
        is DecodedActionSwap -> "Swap"
        is DecodedActionPerpOpen -> "Open position"
        is DecodedActionPerpClose -> "Close position"
        is DecodedActionPerpCollateral -> "Collateral"
        is DecodedActionUnknown -> "Unknown"
        else -> "Vault"
    }
}

internal fun ProposalView.stateLabel(now: Long, unlock: Long? = executableAt): String {
    return when (status) {
        ProposalStatus.V_draft -> if (stale) "Stale" else "Draft"
        ProposalStatus.V_active -> if (stale) "Stale" else "${approved.size} of $threshold approved"
        ProposalStatus.V_approved -> when {
            !isOpen() -> "Stale"
            unlock == null -> "Approved"
            unlock > now -> "Unlocks in ${SignRules.formatCountdown(unlock - now)}"
            else -> "Time lock ended"
        }
        ProposalStatus.V_rejected -> "Rejected"
        ProposalStatus.V_cancelled -> "Cancelled"
        ProposalStatus.V_executed -> "Executed"
    }
}

internal fun ProposalView.warningLabel(): String? = when {
    !hasPair() -> "RPC mismatch"
    SignRules.hasIncompleteDecode(this) -> "Incomplete decode"
    simulation?.verdict == SimulationCheckVerdict.V_contradicted -> "Contradicted"
    flags.any { it.severity == Severity.V_danger } -> "Warning"
    flags.any { it.code == RiskCode.V_NEW_RECIPIENT } -> "New recipient"
    flags.any { it.severity == Severity.V_warn } || kind == ProposalViewKind.V_config -> "Review"
    else -> null
}

internal fun ProposalView.day(now: Long): String {
    val zone = ZoneId.systemDefault()
    val date = Instant.ofEpochMilli(statusAt).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    return when (date) {
        today -> "Today"
        today.minusDays(1) -> "Yesterday"
        else -> date.format(DateTimeFormatter.ofPattern(if (date.year == today.year) "MMM d" else "MMM d, yyyy"))
    }
}

internal fun ProposalView.age(now: Long): String {
    val ms = (now - statusAt).coerceAtLeast(0)
    return if (ms < 86_400_000L) Fmt.age(ms) else day(now)
}

internal fun AssetRef.unit() = paymentUnit()

internal fun RiskCode.explain(): String = when (this) {
    RiskCode.V_VAULT_TAKEOVER -> "The vault could change hands"
    RiskCode.V_AUTHORITY_CHANGE -> "Account authority changes"
    RiskCode.V_TOKEN_DELEGATE_OR_CLOSE -> "Token delegation or account closure"
    RiskCode.V_AGENT_CONFIG_PROPOSAL -> "An agent proposed a settings change"
    RiskCode.V_ORPHANED_SPENDING_LIMIT -> "A removed member may retain a spending limit"
    RiskCode.V_PRICE_TOLERANCE_EXCEEDED -> "Price outside tolerance"
    RiskCode.V_PROVIDER_SPREAD_HIGH -> "Price providers disagree"
    RiskCode.V_DATA_STALE -> "Reference data is stale"
    RiskCode.V_UNKNOWN_PROGRAM -> "Unknown program"
    RiskCode.V_NEW_RECIPIENT -> "New recipient"
    RiskCode.V_DUPLICATE_PAYMENT -> "Possible duplicate payment"
    RiskCode.V_TREASURY_SHARE_HIGH -> "Large share of treasury"
    RiskCode.V_SIMULATION_FAILED -> "Simulation failed"
    RiskCode.V_SIMULATION_CONTRADICTED -> "Simulation contradicts the decoded action"
    RiskCode.V_ENDPOINT_MISMATCH -> "RPC endpoints disagree"
    RiskCode.V_STALES_PENDING_PROPOSALS -> "Pending proposals will become stale"
    RiskCode.V_POLICY_BREACH -> "Outside squadron policy"
    RiskCode.V_TOKEN_SECURITY -> "Check token permissions"
    RiskCode.V_PRICE_BAND_PASSED -> "Price limit passed"
    RiskCode.V_NONCE_USE -> "Uses a durable nonce"
    RiskCode.V_HEALTH -> "Check squadron health"
}
