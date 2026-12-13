package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.INSUFFICIENT_RENT
import com.opensquadron.app.feature.send.ProposalCost
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.Simulated
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.VAULT_RESERVE
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.checkedToken
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.lamports
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.squadrons.STOP
import java.math.BigInteger
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda

/** A successful RPC response alone does not prove which proposal occupies the index. */
internal fun Accounts.matchesVaultReceipt(p: SwapReceipt, creating: Boolean, problem: String): Boolean {
    val tx = this[p.transactionAddress]
    val record = this[p.proposalAddress]
    ensureTransfer(tx != null && record != null && !tx.executable && !record.executable, problem)
    val transaction = SquadsAccounts.decode(tx!!.owner.value, tx.bytes())
    val ballot = SquadsAccounts.decode(record!!.owner.value, record.bytes(), "Proposal") as ProposalAccount
    ensureTransfer(ballot.multisig == p.multisig && ballot.transactionIndex == p.index &&
        ballot.bump == SquadsPda.proposal(p.multisig, p.index).bump, problem)
    if (creating) ensureTransfer(ballot.status is StoredProposalStatus.Active && ballot.approved.isEmpty() &&
        ballot.cancelled.isEmpty() && ballot.rejected.isEmpty(), problem)
    val bump = SquadsPda.transaction(p.multisig, p.index).bump
    return when (transaction) {
        is ConfigTransactionAccount -> {
            ensureTransfer(transaction.multisig == p.multisig && transaction.index == p.index &&
                transaction.bump == bump, problem)
            false
        }
        is VaultTransactionAccount -> {
            ensureTransfer(transaction.multisig == p.multisig && transaction.index == p.index &&
                transaction.bump == bump && transaction.vaultBump ==
                SquadsPda.vault(p.multisig, transaction.vaultIndex).bump, problem)
            transaction.creator == p.creator && transaction.vaultIndex == p.vaultIndex &&
                transaction.ephemeralSignerBumps.isEmpty() &&
                TransferProposal.sha256Hex(MessageCodec.compact(transaction.message)) == p.digest
        }
        else -> throw SendStop(problem)
    }
}

private fun SwapEvidence.walletCost(result: Simulated): Pair<BigInteger, BigInteger> {
    val after = result.accounts
    val p = proposal.receipt
    ensureTransfer(after.matchesVaultReceipt(p, creating = true, SWAP_STOP), SWAP_STOP)
    ensureTransfer(multisigAccount(after[p.multisig], p.multisig) == roster.copy(transactionIndex = p.index) &&
        pinned[p.multisig].lamports() == after[p.multisig].lamports(), SWAP_STOP)
    val rent = after[p.transactionAddress].lamports() + after[p.proposalAddress].lamports()
    ensureTransfer(rent.signum() > 0 && result.fee.signum() > 0 && after[p.creator].nativeAccount() &&
        pinned[p.creator].lamports() - after[p.creator].lamports() == result.fee + rent, SWAP_STOP)
    return result.fee to rent
}

/** A swap changes only the token balance and, on wrapped SOL, its backing lamports. Never accept
 * an altered owner, delegate, close authority, freeze state or unrelated account debit. */
private fun checkTokenChange(before: AccountInfo?, after: AccountInfo?, wrapped: Boolean, delta: BigInteger) {
    val current = requireNotNull(after).bytes()
    if (before == null) {
        ensureTransfer(!wrapped && current.copyOfRange(72, 76).all { it == 0.toByte() } &&
            current.copyOfRange(109, 165).all { it == 0.toByte() }, SWAP_STOP)
    } else {
        val old = before.bytes()
        ensureTransfer(old.size == current.size && old.indices.all { it in 64..71 || old[it] == current[it] } &&
            after.lamports() - before.lamports() == (if (wrapped) delta else BigInteger.ZERO), SWAP_STOP)
    }
}

private fun SwapEvidence.vaultCost(result: Simulated): BigInteger {
    val after = result.accounts
    val vault = order.scope.vault
    val creator = order.scope.creator
    val amount = BigInteger(order.amount)
    val nativeChange = after[vault].lamports() - pinned[vault].lamports()
    ensureTransfer(after[vault].nativeAccount() && after[creator].nativeAccount() && result.fee.signum() > 0 &&
        pinned[creator].lamports() - after[creator].lamports() == result.fee, SWAP_STOP)
    ensureTransfer(after[vault].lamports() >= VAULT_RESERVE, INSUFFICIENT_RENT)

    val debit = if (order.sell.mint == "SOL") {
        ensureTransfer(after[order.source] == null, SWAP_STOP)
        amount
    } else {
        val source = after[order.source]
        ensureTransfer(checkedToken(source, order.sell.token(), vault) == BigInteger(order.sell.raw) - amount, SWAP_STOP)
        checkTokenChange(pinned[order.source], source, order.sell.mint == WRAPPED_SOL, -amount)
        BigInteger.ZERO
    }
    val rent: BigInteger
    val out: BigInteger
    if (order.buy.mint == "SOL") {
        ensureTransfer(after[order.destination] == null, SWAP_STOP)
        rent = BigInteger.ZERO
        out = nativeChange
    } else {
        val destination = after[order.destination]
        out = checkedToken(destination, order.buy.token(), vault) - beforeDestination
        checkTokenChange(pinned[order.destination], destination, order.buy.mint == WRAPPED_SOL, out)
        rent = if (pinned[order.destination] == null) destination.lamports().also {
            ensureTransfer(it.signum() > 0, SWAP_STOP)
        } else BigInteger.ZERO
        ensureTransfer(nativeChange == -(debit + rent), SWAP_STOP)
    }
    ensureTransfer(out >= BigInteger(proposal.quote.minimum), SWAP_STOP)
    return rent
}

internal suspend fun TransferRpc.swapCost(state: SwapEvidence, block: RecentHash): ProposalCost {
    val p = state.proposal.receipt
    val order = state.order
    val slot = maxOf(state.pinned.slot, block.slot)
    val (a, b) = simulate(state.proposal.simulation(block.hash),
        listOf(order.scope.vault, order.source, order.destination, p.creator), slot)
    // The pools can move between endpoints. Both simulations must independently clear the floor,
    // with exactly the reviewed debit and no hidden change to either wallet.
    val tokenRent = state.vaultCost(a)
    ensureTransfer(state.vaultCost(b) == tokenRent && a.fee == b.fee, STOP)
    val (first, second) = simulate(state.proposal.transaction(block.hash),
        listOf(p.multisig, p.creator, p.transactionAddress, p.proposalAddress), slot)
    val cost = state.walletCost(first)
    ensureTransfer(state.walletCost(second) == cost, STOP)
    return ProposalCost(cost.first, cost.second, tokenRent)
}
