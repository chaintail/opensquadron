package com.opensquadron.app.feature.sign

import com.opensquadron.app.data.live.SquadsLivePda
import com.opensquadron.app.feature.assets.PaymentAsset
import com.opensquadron.app.feature.proposals.hasPair
import com.opensquadron.app.feature.proposals.isOpen
import com.opensquadron.app.ui.kit.Fmt
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.decode.extra.configActionFromChain
import opensquadron.chaincore.decode.extra.durationWords
import opensquadron.chaincore.decode.extra.permissionWords
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.wire.SquadsPda

/** A recorded instruction has no historical baseline. Keep its keys separate for full display. */
data class RequestedField(val label: String, val keys: List<Address> = emptyList())

internal fun ProposalView.isRecordedSettings() = kind == ProposalViewKind.V_config && !isOpen()

/**
 * Read only the original instruction arguments. The live decoder still computes a projection
 * against today's roster and spending limits for signing. That projection can describe a
 * second grant or a failed removal even though the original already executed.
 */
internal fun VerifiedProposalSnapshot.recordedSettings(renderer: WordingRenderer): List<RenderedAction> {
    val view = proposal
    if (!view.isRecordedSettings() || !view.hasPair() || configActions.isEmpty() ||
        configActions.size != view.actions.size) return emptyList()
    return try {
        val tx = SquadsPda.transaction(view.multisig.value, view.index.value)
        require(tx.pubkey == view.pdas.transaction.value)
        require(SquadsPda.proposal(view.multisig.value, view.index.value).pubkey == view.pdas.proposal.value)
        val bytes = transactionAccountBytes
        val receipts = view.read.accounts
        require(receipts.single { it.address == view.pdas.transaction }.dataHash == SignCrypto.sha256Hex(bytes))
        require(receipts.count { it.address == view.pdas.proposal } == 1)
        require(receipts.count { it.address == view.multisig } == 1)
        val account = SquadsAccounts.decode(SquadsAccounts.PROGRAM_ID, bytes, "ConfigTransaction")
        require(account is ConfigTransactionAccount && account.actions == configActions)
        require(account.index == view.index.value && account.bump == tx.bump &&
            account.multisig == view.multisig.value && account.creator == view.creator.value)
        require(SignCrypto.extractCanonicalPayload(bytes).payload.contentEquals(payload))
        account.actions.mapIndexed { index, stored ->
            val (op, fields) = configActionFromChain(stored).request(view.multisig)
            val decoded = view.actions[index]
            require(decoded is DecodedActionConfig && decoded.op == op)
            // Preserve the shared operation title. No current projection travels with the record.
            val action = decoded.copy(before = "", after = "")
            val lines = fields.flatMap { field -> listOf(field.label) + field.keys.map { it.value } }
            RenderedAction(action, renderer.describe(action).copy(lines = lines), fields)
        }
    } catch (_: Exception) {
        // Never fill in missing or inconsistent records from current membership or limits.
        emptyList()
    }
}

private fun ConfigAction.request(multisig: Address): Pair<ConfigOp, List<RequestedField>> = when (this) {
    is ConfigActionAddMember -> ConfigOp.V_addMember to listOf(
        RequestedField("Member", listOf(newMember.key)),
        RequestedField("Permissions · ${permissionWords(newMember)}"),
    )
    is ConfigActionRemoveMember -> ConfigOp.V_removeMember to listOf(RequestedField("Member", listOf(oldMember)))
    is ConfigActionChangeThreshold -> ConfigOp.V_changeThreshold to listOf(
        RequestedField(if (newThreshold == 1L) "1 approval required" else "$newThreshold approvals required"),
    )
    is ConfigActionSetTimeLock -> ConfigOp.V_setTimeLock to listOf(
        RequestedField("Time lock · ${durationWords(newTimeLock)}"),
    )
    is ConfigActionSetRentCollector -> ConfigOp.V_setRentCollector to listOf(
        newRentCollector?.let { RequestedField("Rent collector", listOf(it)) }
            ?: RequestedField("No collector. Account rent can’t be reclaimed."),
    )
    is ConfigActionAddSpendingLimit -> ConfigOp.V_addSpendingLimit to grantFields(multisig)
    is ConfigActionRemoveSpendingLimit -> ConfigOp.V_removeSpendingLimit to listOf(
        RequestedField("Spending limit account", listOf(spendingLimit)),
    )
}

private fun ConfigActionAddSpendingLimit.grantFields(multisig: Address): List<RequestedField> = buildList {
    val unit = PaymentAsset.entries.firstOrNull { it.mint == mint.value }
    val cap = if (unit != null) "${Fmt.rawToExact(amount.value, unit.decimals)} ${unit.name}"
        else "${amount.value} raw units"
    val interval = when (period) {
        SpendingLimitPeriod.V_oneTime -> "once"
        SpendingLimitPeriod.V_day -> "per day"
        SpendingLimitPeriod.V_week -> "per week"
        SpendingLimitPeriod.V_month -> "per month (30 days)"
    }
    add(RequestedField("Vault $vaultIndex"))
    add(RequestedField("Original cap · $cap $interval"))
    if (unit != PaymentAsset.SOL) add(RequestedField("Token mint", listOf(Address(mint.value))))
    add(RequestedField(if (members.isEmpty()) "No members listed" else "Allowed members", members))
    add(RequestedField(if (destinations.isEmpty()) "Any destination" else "Allowed destinations", destinations))
    val limit = SquadsLivePda.spendingLimit(multisig.value, createKey.value)
    add(RequestedField("Spending limit account", listOf(Address(limit))))
    add(RequestedField("Creation key", listOf(createKey)))
}
