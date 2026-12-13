package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.INSUFFICIENT_RENT
import com.opensquadron.app.feature.send.ProposalCost
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SIMULATION_STOP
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
import com.opensquadron.app.feature.swap.matchesVaultReceipt
import com.opensquadron.app.feature.swap.nativeAccount
import java.math.BigInteger
import java.math.BigInteger.ZERO
import opensquadron.chaincore.model.AccountInfo

internal const val VENUE_STOP = "The simulated request didn’t match this position. Check the vault, collateral and account rent."

/** The keeper has not filled anything yet. Only the reviewed pending request and the
 * exact collateral movement into its escrow may appear in the venue simulation. */
private fun JupiterPacket.checkRequest(row: AccountInfo?, observedAt: Long) {
    with(JupiterReader(row, request, REQUEST_TAG)) {
        ensureTransfer(key() == scope.vault && key() == JUP_POOL && key() == contract.market.custody &&
            key() == contract.position && key() == token.mint, VENUE_STOP)
        val opened = i64()
        val updated = i64()
        val now = observedAt / 1000
        ensureTransfer(opened in (now - 90)..(now + 30) && (updated == 0L || updated in opened..(now + 30)), VENUE_STOP)
        val amount = u64()
        val collateral = u64()
        val change = byte()
        val type = byte()
        val side = byte()
        val price = optional { u64() }
        val minOut = optional { u64() }
        val swap = optional { u64() }
        val trigger = optional { u64() }
        val triggerDirection = optional { flag() }
        val entire = optional { flag() }
        val executed = flag()
        val counter = u64()
        val bump = byte()
        val referral = optional { key() }
        ensureTransfer(type == 0 && side == contract.sideTag && price == plan.limit && minOut == null && swap == null &&
            trigger == null && triggerDirection == null && !executed && counter.toString() == index &&
            bump == requestBump && referral == null, VENUE_STOP)
        if (plan.opening) ensureTransfer(change == 1 && amount == plan.notional && collateral == plan.margin &&
            entire == null, VENUE_STOP)
        else ensureTransfer(change == 2 && amount == ZERO && collateral == ZERO && entire == true, VENUE_STOP)
    }
}

private fun Accounts.checkPayer(key: String, previous: Accounts, cost: BigInteger) {
    ensureTransfer(this[key].nativeAccount() && previous[key].nativeAccount() &&
        previous[key].lamports() - this[key].lamports() == cost, VENUE_STOP)
}

private fun JupiterPacket.vaultEffect(state: JupiterSnapshot, result: Simulated): BigInteger {
    val before = state.pinned
    val after = result.accounts
    val vault = scope.vault
    ensureTransfer(result.fee > ZERO && after[vault].nativeAccount(), VENUE_STOP)
    after.checkPayer(scope.creator, before, result.fee)
    checkRequest(after[request], state.observedAt)
    val transferred = if (plan.opening) plan.margin else ZERO
    val balance = before[vaultToken]?.let { checkedToken(it, token, vault) } ?: ZERO
    val pending = after[escrow]
    ensureTransfer(checkedToken(pending, token, request) == transferred && pending!!.lamports() > ZERO &&
        pending.bytes().copyOfRange(72, 76).all { it.toInt() == 0 } &&
        pending.bytes().copyOfRange(129, 133).all { it.toInt() == 0 }, VENUE_STOP)
    val source = after[vaultToken] ?: throw SendStop(VENUE_STOP)
    ensureTransfer(checkedToken(source, token, vault) == balance - transferred, VENUE_STOP)
    before[vaultToken]?.let { original ->
        val expected = original.bytes()
        (balance - transferred).u64le().copyInto(expected, 64)
        ensureTransfer(source.lamports() == original.lamports() && source.bytes().contentEquals(expected), VENUE_STOP)
    }
    val position = after[contract.position] ?: throw SendStop(VENUE_STOP)
    val record = positionState(contract, position)
    if (plan.opening) {
        ensureTransfer(record.size == ZERO && record.collateral == ZERO, VENUE_STOP)
    } else {
        ensureTransfer(record == plan.position && position.copy(slot = 0) == before[contract.position]?.copy(slot = 0), VENUE_STOP)
    }
    val createdKeys = listOf(vaultToken, contract.position, request, escrow).filter { before[it] == null }
    val rent = createdKeys.fold(ZERO) { sum, key ->
        sum + after[key].lamports().also { ensureTransfer(it > ZERO, VENUE_STOP) }
    }
    ensureTransfer(before[vault].lamports() - after[vault].lamports() == rent, VENUE_STOP)
    ensureTransfer(after[vault].lamports() >= VAULT_RESERVE, INSUFFICIENT_RENT)
    return rent
}

private fun JupiterPacket.proposalEffect(state: JupiterSnapshot, result: Simulated): Pair<BigInteger, BigInteger> {
    val after = result.accounts
    val p = receipt
    ensureTransfer(after.matchesVaultReceipt(p, creating = true, VENUE_STOP) &&
        multisigAccount(after[p.multisig], p.multisig) == state.roster.copy(transactionIndex = p.index) &&
        state.pinned[p.multisig].lamports() == after[p.multisig].lamports(), VENUE_STOP)
    val transactionRent = after[p.transactionAddress].lamports()
    val proposalRent = after[p.proposalAddress].lamports()
    ensureTransfer(transactionRent > ZERO && proposalRent > ZERO && result.fee > ZERO, VENUE_STOP)
    val rent = transactionRent + proposalRent
    after.checkPayer(p.creator, state.pinned, rent + result.fee)
    return result.fee to rent
}

internal suspend fun TransferRpc.jupiterCost(
    packet: JupiterPacket, state: JupiterSnapshot, block: RecentHash,
): ProposalCost = try {
    with(packet) {
        val minSlot = maxOf(block.slot, state.pinned.slot)
        val (a, b) = simulate(simulation(block.hash),
            listOf(scope.creator, scope.vault, vaultToken, contract.position, request, escrow), minSlot)
        val venue = vaultEffect(state, a)
        ensureTransfer(a.fee == b.fee && vaultEffect(state, b) == venue, STOP)
        val p = receipt
        val (left, right) = simulate(transaction(block.hash),
            listOf(p.multisig, p.creator, p.transactionAddress, p.proposalAddress), minSlot)
        val wallet = proposalEffect(state, left)
        ensureTransfer(proposalEffect(state, right) == wallet, STOP)
        ProposalCost(wallet.first, wallet.second, venue)
    }
} catch (e: SendStop) {
    if (e.detail == SIMULATION_STOP) throw SendStop(VENUE_STOP)
    throw e
}
