package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.decodeDecimals
import com.opensquadron.app.feature.assets.decodeToken
import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.swap.WRAPPED_SOL
import java.math.BigInteger
import java.util.Base64
import opensquadron.chaincore.accounts.ConfigTransactionAccount
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.accounts.VaultTransactionAccount
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda

internal fun AccountInfo?.lamports(): BigInteger = this?.lamports?.value?.let(::BigInteger) ?: BigInteger.ZERO
internal fun AccountInfo.bytes(): ByteArray = Base64.getDecoder().decode(dataB64)

private fun AccountInfo?.native(): Boolean = this == null || (!executable && owner.value == Programs.SYSTEM && dataB64.isEmpty())

internal fun multisigAccount(info: AccountInfo?, address: String): MultisigAccount {
    ensureTransfer(info != null && info.address.value == address && !info.executable, CHANGED)
    val account = SquadsAccounts.decode(info!!.owner.value, info.bytes(), "Multisig") as MultisigAccount
    ensureTransfer(CreateBuilder.multisigAddress(account.createKey) == address &&
        account.members.map { it.key }.distinct().size == account.members.size &&
        account.members.all { it.permissions.mask in 0..7 } &&
        account.threshold in 1..account.members.count { it.permissions.mask and 2 != 0 } &&
        BigInteger(account.transactionIndex) >= BigInteger(account.staleTransactionIndex), CHANGED)
    return account
}

/** Admit classic accounts and the zero-length ImmutableOwner extension only. */
internal fun checkedToken(info: AccountInfo?, token: TransferAsset.Token, owner: String): BigInteger {
    if (info == null) throw SendStop(CHANGED)
    val bytes = info.bytes()
    val simple = bytes.size == 165 || (token.program == Programs.TOKEN_2022 && bytes.size == 170 &&
        bytes.copyOfRange(165, 170).contentEquals(byteArrayOf(2, 7, 0, 0, 0)))
    ensureTransfer(simple, UNSUPPORTED_TOKEN)
    val account = decodeToken(info, token.program, Address(owner))
    ensureTransfer(account.mint == token.mint && !account.frozen, UNSUPPORTED_TOKEN)
    return account.raw
}

internal fun checkMint(info: AccountInfo?, token: TransferAsset.Token) {
    // Extension-bearing mints (including transfer fees and hooks) require their own review and fee model.
    ensureTransfer(info != null && info.address.value == token.mint && info.bytes().size == 82, UNSUPPORTED_TOKEN)
    ensureTransfer(decodeDecimals(info!!, token.program) == token.decimals, CHANGED)
    when (token.mint) {
        USD_COIN -> ensureTransfer(token.decimals == 6 && token.program == Programs.TOKEN, UNSUPPORTED_TOKEN)
        WRAPPED_SOL -> ensureTransfer(token.decimals == 9 && token.program == Programs.TOKEN, UNSUPPORTED_TOKEN)
    }
}

internal data class TransferState(
    val draft: TransferDraft,
    val proposal: TransferProposal,
    val roster: MultisigAccount,
    val accounts: Accounts,
    val beforeDestinations: List<BigInteger>,
) {
    val nativeBalance get() = accounts[proposal.vault].lamports()
    val walletBalance get() = accounts[proposal.creator].lamports()
    val newAccounts get() = proposal.payments.count { it.createRecipientAccount }
    val requiresAta get() = newAccounts > 0
    fun balance(unit: TransferAsset) = accounts.sourceBalance(proposal, unit)

    fun checkUnchanged(next: TransferState) {
        ensureTransfer(next.proposal == proposal && next.accounts.slot >= accounts.slot && accounts.sameState(next.accounts), CHANGED)
    }
}

private fun Accounts.sourceBalance(proposal: TransferProposal, unit: TransferAsset): BigInteger = when (unit) {
    TransferAsset.Sol -> this[proposal.vault].lamports()
    is TransferAsset.Token -> {
        checkMint(this[unit.mint], unit)
        checkedToken(this[proposal.sources.getValue(unit)], unit, proposal.vault)
    }
}

/** The message keeps every ordered payment. Simulation returns one closing balance per account. */
private fun TransferProposal.destinationTotal(index: Int): BigInteger =
    payments.indices.filter { destinations[it] == destinations[index] }.sumOf { BigInteger(payments[it].amountRaw) }

/** The form supplies a mint hint. It cannot select either of the token account addresses. */
internal suspend fun TransferRpc.transferState(
    draft: TransferDraft,
    minSlot: Long,
    expected: TransferProposal? = null,
): TransferState {
    val scope = draft.scope
    ensureTransfer(pair == scope.endpoints, CHANGED)
    val address = scope.multisig.value
    val first = if (expected == null) verified(listOf(address), minSlot) else null
    val nextIndex = expected?.index ?: (BigInteger(multisigAccount(first!![address], address).transactionIndex) +
        BigInteger.ONE).also { ensureTransfer(it.bitLength() <= 64, CHANGED) }.toString()
    val asset = if (draft.holding.mint == "SOL") TransferAsset.Sol else TransferAsset.Token(
        draft.holding.mint, draft.holding.decimals, draft.program, false,
    )
    val base = TransferProposal(
        address, nextIndex, scope.vaultIndex, scope.creator.value, draft.recipient.value, asset, draft.amount, draft.memo,
        draft.additional,
    )
    val keys = buildSet {
        add(address)
        add(base.vault)
        add(base.creator)
        base.payments.forEach { add(it.recipient) }
        add(base.transactionAddress)
        add(base.proposalAddress)
        base.totals.keys.filterIsInstance<TransferAsset.Token>().forEach { token ->
            add(token.mint)
            add(base.sources.getValue(token))
        }
        addAll(base.destinations)
        draft.lookups?.keys?.forEach { ensureTransfer(add(it), CHANGED) }
    }
    val all = verified(keys.toList(), first?.slot ?: minSlot)
    draft.lookups?.verify(all)
    val roster = multisigAccount(all[address], address)
    ensureTransfer(BigInteger(roster.transactionIndex) + BigInteger.ONE == BigInteger(nextIndex) &&
        all[base.transactionAddress] == null && all[base.proposalAddress] == null, CHANGED)
    ensureTransfer(roster.members.singleOrNull { it.key == base.creator }?.let { it.permissions.mask and 1 != 0 } == true,
        NOT_INITIATOR)
    ensureTransfer(all[base.vault].native(), CHANGED)
    ensureTransfer(all[base.creator] != null && all[base.creator].native(), "The connected wallet needs SOL for fees and rent.")
    for ((unit, total) in base.totals) {
        val balance = all.sourceBalance(base, unit)
        if (unit == asset) {
            ensureTransfer(balance.toString() == draft.holding.raw && total == draft.totalRaw, CHANGED)
        }
        val available = if (unit == TransferAsset.Sol) balance - VAULT_RESERVE else balance
        val mint = (unit as? TransferAsset.Token)?.mint ?: "SOL"
        ensureTransfer(total <= available, if (base.mixed)
            "The combined payments exceed the available balance for $mint." else INSUFFICIENT)
    }
    val destinations = base.payments.mapIndexed { i, line ->
        ensureTransfer(all[line.recipient].native(),
            "Recipient ${i + 1} is a program account. Use a wallet or vault address.")
        val account = all[base.destinations[i]]
        val current = when (val unit = base.assets[i]) {
            TransferAsset.Sol -> account.lamports()
            is TransferAsset.Token -> account?.let { checkedToken(it, unit, line.recipient) } ?: BigInteger.ZERO
        }
        ensureTransfer((current + base.destinationTotal(i)).bitLength() <= 64, "Recipient ${i + 1} can’t hold this amount.")
        current
    }
    fun create(index: Int): Boolean {
        val key = base.destinations[index]
        return base.assets[index] is TransferAsset.Token && all[key] == null && base.destinations.indexOf(key) == index
    }
    val extra = base.additional?.let { more ->
        more.withVerifiedLines(more.lines.mapIndexed { i, line -> line.copy(createRecipientAccount = create(i + 1)) })
    }
    val firstAsset = if (asset is TransferAsset.Token) asset.copy(createRecipientAccount = create(0)) else asset
    val proposal = base.copy(asset = firstAsset, additional = extra)
    ensureTransfer((expected == null || expected == proposal) && proposal.totals == base.totals, CHANGED)
    return TransferState(draft, proposal, roster, all, destinations)
}

internal data class ProposalCost(val fee: BigInteger, val proposalRent: BigInteger, val tokenRent: BigInteger) {
    val walletCost get() = fee + proposalRent
}

/** Both simulated and settled instructions must match the exact, locally compiled compact message. */
/** False only for a valid, independently confirmed occupant of this exact proposal index. */
internal fun Accounts.matchesProposal(proposal: TransferProposal, creating: Boolean): Boolean {
    val tx = this[proposal.transactionAddress]
    val record = this[proposal.proposalAddress]
    ensureTransfer(tx != null && record != null && !tx.executable && !record.executable, SIMULATION_STOP)
    val transaction = SquadsAccounts.decode(tx!!.owner.value, tx.bytes())
    val proposalAccount = SquadsAccounts.decode(record!!.owner.value, record.bytes(), "Proposal") as ProposalAccount
    ensureTransfer(proposalAccount.multisig == proposal.multisig && proposalAccount.transactionIndex == proposal.index &&
        proposalAccount.bump == SquadsPda.proposal(proposal.multisig, proposal.index).bump, SIMULATION_STOP)
    if (creating) ensureTransfer(proposalAccount.status is StoredProposalStatus.Active &&
        proposalAccount.approved.isEmpty() && proposalAccount.cancelled.isEmpty() && proposalAccount.rejected.isEmpty(),
        SIMULATION_STOP)
    val bump = SquadsPda.transaction(proposal.multisig, proposal.index).bump
    when (transaction) {
        is ConfigTransactionAccount -> {
            ensureTransfer(transaction.multisig == proposal.multisig && transaction.index == proposal.index &&
                transaction.bump == bump, SIMULATION_STOP)
            return false
        }
        is VaultTransactionAccount -> {
            ensureTransfer(transaction.multisig == proposal.multisig && transaction.index == proposal.index &&
                transaction.bump == bump && transaction.vaultBump ==
                SquadsPda.vault(proposal.multisig, transaction.vaultIndex).bump, SIMULATION_STOP)
            return transaction.creator == proposal.creator && transaction.vaultIndex == proposal.vaultIndex &&
                transaction.ephemeralSignerBumps.isEmpty() &&
                MessageCodec.compact(transaction.message).contentEquals(proposal.compactMessage())
        }
        else -> throw SendStop(SIMULATION_STOP)
    }
}

internal fun TransferState.checkProposalSimulation(simulation: Simulated): Pair<BigInteger, BigInteger> {
    val after = simulation.accounts
    val p = proposal
    ensureTransfer(after.matchesProposal(p, creating = true), SIMULATION_STOP)
    val post = multisigAccount(after[p.multisig], p.multisig)
    ensureTransfer(post == roster.copy(transactionIndex = p.index) &&
        accounts[p.multisig].lamports() == after[p.multisig].lamports(), SIMULATION_STOP)
    val rent = after[p.transactionAddress].lamports() + after[p.proposalAddress].lamports()
    ensureTransfer(rent.signum() > 0 && simulation.fee.signum() > 0 && after[p.creator].native() &&
        walletBalance - after[p.creator].lamports() == simulation.fee + rent, SIMULATION_STOP)
    return simulation.fee to rent
}

internal fun TransferState.checkVaultSimulation(simulation: Simulated): BigInteger {
    val p = proposal
    val after = simulation.accounts
    ensureTransfer(after[p.vault].native() && after[p.creator].native(), SIMULATION_STOP)
    val actorDelta = p.payments.indices.filter { p.assets[it] == TransferAsset.Sol && p.payments[it].recipient == p.creator }
        .sumOf { BigInteger(p.payments[it].amountRaw) }
    ensureTransfer(simulation.fee.signum() > 0 && after[p.creator].lamports() == walletBalance + actorDelta - simulation.fee,
        SIMULATION_STOP)
    fun unchangedToken(address: String) {
        val old = accounts[address] ?: throw SendStop(SIMULATION_STOP)
        val fresh = after[address] ?: throw SendStop(SIMULATION_STOP)
        val before = old.bytes()
        val current = fresh.bytes()
        // Only the balance may change. Wrapped SOL and extension effects need their own accounting.
        ensureTransfer(old.lamports == fresh.lamports && before.size == current.size &&
            before.indices.all { it in 64..71 || before[it] == current[it] }, SIMULATION_STOP)
    }

    // Native transfers and every newly created account debit one shared vault balance.
    val sentSol = p.totals[TransferAsset.Sol] ?: BigInteger.ZERO
    for ((unit, total) in p.totals) {
        if (unit !is TransferAsset.Token) continue
        val source = p.sources.getValue(unit)
        ensureTransfer(checkedToken(after[source], unit, p.vault) == balance(unit) - total, SIMULATION_STOP)
        unchangedToken(source)
    }
    var rent = BigInteger.ZERO
    p.payments.forEachIndexed { i, line ->
        val key = p.destinations[i]
        if (p.destinations.indexOf(key) != i) return@forEachIndexed
        val destination = after[key]
        val expected = beforeDestinations[i] + p.destinationTotal(i)
        when (val unit = p.assets[i]) {
            TransferAsset.Sol -> {
                val fee = if (key == p.creator) simulation.fee else BigInteger.ZERO
                ensureTransfer(destination != null && destination.native() && destination.lamports() == expected - fee,
                    SIMULATION_STOP)
            }
            is TransferAsset.Token -> {
                ensureTransfer(checkedToken(destination, unit, line.recipient) == expected, SIMULATION_STOP)
                if (line.createRecipientAccount) {
                    ensureTransfer(accounts[key] == null && destination.lamports().signum() > 0, SIMULATION_STOP)
                    // A new ATA cannot arrive with a delegate or a separate close authority.
                    val bytes = requireNotNull(destination).bytes()
                    ensureTransfer((72..107).all { bytes[it] == 0.toByte() } &&
                        (121..164).all { bytes[it] == 0.toByte() }, SIMULATION_STOP)
                    rent += destination.lamports()
                } else unchangedToken(key)
            }
        }
    }
    val remaining = after[p.vault].lamports()
    ensureTransfer(nativeBalance - remaining == sentSol + rent, SIMULATION_STOP)
    if (requiresAta || sentSol.signum() > 0) ensureTransfer(remaining >= VAULT_RESERVE, INSUFFICIENT_RENT)
    return rent
}

internal suspend fun TransferRpc.simulatedCost(state: TransferState, block: RecentHash): ProposalCost {
    val p = state.proposal
    val minSlot = maxOf(state.accounts.slot, block.slot)
    // SolanaWire rejects either packet over 1,232 bytes before any simulation or wallet request.
    val (inner, outer) = try {
        opensquadron.chaincore.tx.wire.SolanaWire.v0(p.creator, block.hash, p.innerInstructions()) to p.transaction(block.hash)
    } catch (_: IllegalArgumentException) {
        throw SendStop("This proposal can’t fit in a transaction. Shorten the memo or remove a recipient.")
    }
    val vaultKeys = (listOf(p.vault, p.source, p.creator) + p.sources.values + p.destinations).distinct()
    val (a, b) = simulate(inner, vaultKeys, minSlot)
    val rent = state.checkVaultSimulation(a)
    ensureTransfer(state.checkVaultSimulation(b) == rent && a.accounts.sameState(b.accounts), STOP)
    val (first, second) = simulate(outer,
        listOf(p.multisig, p.creator, p.transactionAddress, p.proposalAddress), minSlot)
    val wallet = state.checkProposalSimulation(first)
    // Clock timestamps in proposal state may differ. Independently check all instructions, roles and debits.
    ensureTransfer(state.checkProposalSimulation(second) == wallet, STOP)
    return ProposalCost(wallet.first, wallet.second, rent)
}
