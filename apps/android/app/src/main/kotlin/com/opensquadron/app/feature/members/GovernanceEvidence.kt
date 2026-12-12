package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SIMULATION_STOP
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.Simulated
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.lamports
import com.opensquadron.app.feature.squadrons.STOP
import java.math.BigInteger
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.ProgramConfigAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.MemberPermissions
import opensquadron.chaincore.tx.create.ConfigBuilder
import opensquadron.chaincore.tx.create.ConfigProposal
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.GovernanceTransaction
import opensquadron.chaincore.tx.create.SquadronCreation
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda

internal data class GovernanceCost(
    val networkFee: BigInteger,
    val rent: BigInteger,
    val creationFee: BigInteger,
) {
    val total get() = networkFee + rent + creationFee
    init {
        require(networkFee.signum() > 0 && rent.signum() > 0 && creationFee.signum() >= 0 && total.bitLength() <= 64)
    }
}

internal data class ProgramTerms(val slot: Long, val treasury: String, val fee: BigInteger)

internal fun programTerms(row: AccountInfo?): ProgramTerms {
    ensureTransfer(row != null && row.address.value == GovernancePda.programConfig.pubkey && !row.executable, STOP)
    val state = SquadsAccounts.decode(row!!.owner.value, row.bytes(), "ProgramConfig") as ProgramConfigAccount
    ensureTransfer(state.treasury !in setOf(Programs.SYSTEM, SquadsAccounts.PROGRAM_ID, row.address.value), STOP)
    return ProgramTerms(row.slot, state.treasury, state.multisigCreationFee.toBigInteger())
}

internal suspend fun TransferRpc.programTerms(): ProgramTerms {
    mainnet()
    val key = GovernancePda.programConfig.pubkey
    return programTerms(verified(listOf(key), 0L)[key])
}

internal class GovernancePlan private constructor(
    val order: GovernanceTransaction,
    val snapshot: GovernanceSnapshot?,
    val change: ChangeRequest?,
    val program: ProgramTerms?,
) {
    val minSlot: Long get() = program?.slot ?: requireNotNull(snapshot).slot

    companion object {
        fun config(snapshot: GovernanceSnapshot, actor: Address, change: ChangeRequest) =
            GovernancePlan(change.build(snapshot, actor), snapshot, change, null)

        fun create(order: SquadronCreation, terms: ProgramTerms): GovernancePlan {
            ensureTransfer(order.treasury == terms.treasury, CHANGED)
            return GovernancePlan(order, null, null, terms)
        }
    }
}

internal data class GovernanceState(val plan: GovernancePlan, val accounts: Accounts) {
    val order get() = plan.order
    val balance get() = accounts[order.creator].lamports()

    fun unchanged(next: GovernanceState) {
        ensureTransfer(next.accounts.slot >= accounts.slot && accounts.sameState(next.accounts) &&
            plan.order.intent() == next.plan.order.intent(), CHANGED)
    }
}

private fun AccountInfo?.wallet() = this != null && !executable && owner.value == Programs.SYSTEM && dataB64.isEmpty()

internal suspend fun GovernanceRpc.inspect(plan: GovernancePlan, minSlot: Long): GovernanceState {
    val order = plan.order
    var floor = maxOf(minSlot, plan.minSlot)
    val keys = linkedSetOf(order.creator, order.multisig)
    when (order) {
        is SquadronCreation -> {
            keys += listOf(order.createKey, order.vault, order.treasury, GovernancePda.programConfig.pubkey)
        }
        is ConfigProposal -> {
            keys += listOf(order.transactionAddress, order.proposalAddress)
            val request = requireNotNull(plan.change)
            if (request.dependsOnLimits) {
                val fresh = limits(order.multisig, floor)
                ensureTransfer(fresh.entries == plan.snapshot?.limits?.entries, CHANGED)
                floor = fresh.slot
            }
            for (action in order.actions) when (action) {
                is StoredConfigAction.AddSpendingLimit -> {
                    keys += GovernancePda.spendingLimit(order.multisig, action.createKey).pubkey
                    keys += SquadsPda.vault(order.multisig, action.vaultIndex).pubkey
                    if (action.mint != NATIVE) keys += action.mint
                }
                is StoredConfigAction.RemoveSpendingLimit -> keys += action.spendingLimit
                is StoredConfigAction.SetRentCollector -> action.newRentCollector?.let { keys.add(it) }
                else -> Unit
            }
        }
    }
    ensureTransfer(keys.size <= 100, "This change needs too many accounts. Review individual limits first.")
    val read = verified(keys.toList(), floor)
    ensureTransfer(read[order.creator].wallet(), "The connected wallet needs SOL for fees and account rent.")
    when (order) {
        is SquadronCreation -> {
            val terms = programTerms(read[GovernancePda.programConfig.pubkey])
            ensureTransfer(terms.treasury == order.treasury && terms.fee == plan.program?.fee, CHANGED)
            ensureTransfer(read[order.multisig] == null && read[order.createKey] == null && read[order.vault] == null, CHANGED)
            ensureTransfer(read[order.treasury]?.executable != true, CHANGED)
        }
        is ConfigProposal -> {
            val snapshot = requireNotNull(plan.snapshot)
            val roster = verifiedRoster(read[order.multisig], order.multisig)
            ensureTransfer(roster == snapshot.roster && !roster.controlled && roster.canPropose(Address(order.creator)) &&
                read[order.transactionAddress] == null && read[order.proposalAddress] == null, CHANGED)
            val expected = requireNotNull(plan.change).build(snapshot, Address(order.creator))
            ensureTransfer(expected.intent() == order.intent() && expected.actions == order.actions, CHANGED)
            for (action in order.actions) when (action) {
                is StoredConfigAction.AddSpendingLimit -> {
                    val vault = SquadsPda.vault(order.multisig, action.vaultIndex).pubkey
                    val allowed = GovernancePda.spendingLimit(order.multisig, action.createKey).pubkey
                    val precision = if (action.mint == NATIVE) LimitPrecision.Sol else mintPrecision(action.mint, read[action.mint])
                    ensureTransfer(read[allowed] == null && read[vault].wallet() && precision == requireNotNull(plan.change).precision, CHANGED)
                }
                is StoredConfigAction.RemoveSpendingLimit -> {
                    val stored = read[action.spendingLimit] ?: throw SendStop(CHANGED)
                    ensureTransfer(snapshot.limits?.entries?.contains(decodeLimit(stored, order.multisig)) == true, CHANGED)
                }
                is StoredConfigAction.SetRentCollector -> action.newRentCollector?.let {
                    ensureTransfer(read[it] == null || read[it].wallet(), "Choose a wallet or vault that can receive account rent.")
                }
                else -> Unit
            }
        }
    }
    return GovernanceState(plan, read)
}

internal fun MultisigAccount.permissions() = members.map {
    MemberPermissions(Address(it.key), it.canInitiate, it.canVote, it.canExecute)
}

internal fun configPayload(
    accounts: Accounts, id: String, index: String, creating: Boolean,
): Pair<String, String>? {
    val tx = SquadsPda.transaction(id, index)
    val proposal = SquadsPda.proposal(id, index)
    val txRow = accounts[tx.pubkey] ?: throw SendStop(SIMULATION_STOP)
    val pRow = accounts[proposal.pubkey] ?: throw SendStop(SIMULATION_STOP)
    ensureTransfer(!txRow.executable && !pRow.executable, STOP)
    val p = SquadsAccounts.decode(pRow.owner.value, pRow.bytes(), "Proposal") as ProposalAccount
    ensureTransfer(p.multisig == id && p.transactionIndex == index && p.bump == proposal.bump, STOP)
    if (creating) ensureTransfer(p.status is StoredProposalStatus.Active && p.approved.isEmpty() &&
        p.cancelled.isEmpty() && p.rejected.isEmpty(), SIMULATION_STOP)
    val stored = SquadsAccounts.decode(txRow.owner.value, txRow.bytes())
    if (stored !is ConfigTransactionAccount) {
        ensureTransfer(stored is opensquadron.chaincore.accounts.VaultTransactionAccount &&
            stored.multisig == id && stored.index == index && stored.bump == tx.bump, STOP)
        return null
    }
    ensureTransfer(stored.multisig == id && stored.index == index && stored.bump == tx.bump, STOP)
    return stored.creator to TransferProposal.sha256Hex(ConfigBuilder.payload(stored.actions))
}

private fun GovernanceState.cost(sim: Simulated): GovernanceCost {
    val after = sim.accounts
    val owner = order.creator
    ensureTransfer(after[owner].wallet() && sim.fee.signum() > 0, SIMULATION_STOP)
    val cost = when (val tx = order) {
        is ConfigProposal -> {
            val stored = configPayload(after, tx.multisig, tx.index, creating = true)
            ensureTransfer(stored == (owner to tx.intent().payloadHash), SIMULATION_STOP)
            val roster = verifiedRoster(after[tx.multisig], tx.multisig)
            ensureTransfer(roster == plan.snapshot!!.roster.copy(transactionIndex = tx.index) &&
                accounts[tx.multisig].lamports() == after[tx.multisig].lamports(), SIMULATION_STOP)
            val rent = after[tx.transactionAddress].lamports() + after[tx.proposalAddress].lamports()
            GovernanceCost(sim.fee, rent, BigInteger.ZERO)
        }
        is SquadronCreation -> {
            val roster = verifiedRoster(after[tx.multisig], tx.multisig)
            ensureTransfer(roster.createKey == tx.createKey && !roster.controlled && roster.threshold == tx.threshold &&
                roster.timeLock == tx.timeLockSeconds && roster.permissions() == tx.members &&
                roster.rentCollector == tx.rentCollector && roster.transactionIndex == "0" &&
                roster.staleTransactionIndex == "0", SIMULATION_STOP)
            val paid = after[tx.treasury].lamports() - accounts[tx.treasury].lamports()
            ensureTransfer(paid == plan.program?.fee, SIMULATION_STOP)
            GovernanceCost(sim.fee, after[tx.multisig].lamports(), paid)
        }
    }
    ensureTransfer(balance - after[owner].lamports() == cost.total, SIMULATION_STOP)
    return cost
}

internal suspend fun TransferRpc.governanceCost(state: GovernanceState, hash: RecentHash): GovernanceCost {
    val keys = when (val tx = state.order) {
        is ConfigProposal -> listOf(tx.creator, tx.multisig, tx.transactionAddress, tx.proposalAddress)
        is SquadronCreation -> listOf(tx.creator, tx.multisig, tx.treasury)
    }
    val wire = try {
        state.order.transaction(hash.hash)
    } catch (_: IllegalArgumentException) {
        throw SendStop("This transaction doesn’t fit one wallet request. Use fewer entries and review again.")
    }
    val (a, b) = simulate(wire, keys, maxOf(state.accounts.slot, hash.slot))
    val cost = state.cost(a)
    ensureTransfer(cost == state.cost(b), STOP)
    return cost
}
