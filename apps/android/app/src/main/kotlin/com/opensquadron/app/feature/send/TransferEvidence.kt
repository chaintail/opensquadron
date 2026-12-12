package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.decodeDecimals
import com.opensquadron.app.feature.assets.decodeToken
import com.opensquadron.app.feature.squadrons.STOP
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
}

internal data class TransferState(
    val draft: TransferDraft,
    val proposal: TransferProposal,
    val roster: MultisigAccount,
    val accounts: Accounts,
    val beforeDestination: BigInteger,
) {
    val nativeBalance get() = accounts[proposal.vault].lamports()
    val walletBalance get() = accounts[proposal.creator].lamports()
    val requiresAta get() = (proposal.asset as? TransferAsset.Token)?.createRecipientAccount == true

    fun checkUnchanged(next: TransferState) {
        ensureTransfer(next.proposal == proposal && next.accounts.slot >= accounts.slot && accounts.sameState(next.accounts), CHANGED)
    }
}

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
    )
    val keys = buildSet {
        add(address)
        add(base.vault)
        add(base.creator)
        add(base.recipient)
        add(base.transactionAddress)
        add(base.proposalAddress)
        if (asset is TransferAsset.Token) {
            add(asset.mint)
            add(base.source)
            add(base.destination)
        }
    }
    val all = verified(keys.toList(), first?.slot ?: minSlot)
    val roster = multisigAccount(all[address], address)
    ensureTransfer(BigInteger(roster.transactionIndex) + BigInteger.ONE == BigInteger(nextIndex) &&
        all[base.transactionAddress] == null && all[base.proposalAddress] == null, CHANGED)
    ensureTransfer(roster.members.singleOrNull { it.key == base.creator }?.let { it.permissions.mask and 1 != 0 } == true,
        NOT_INITIATOR)
    ensureTransfer(all[base.vault].native(), CHANGED)
    ensureTransfer(all[base.creator] != null && all[base.creator].native(), "The connected wallet needs SOL for fees and rent.")
    ensureTransfer(all[base.recipient].native(), "Use the recipient’s wallet or vault address. This is a program account.")
    val proposal: TransferProposal
    val balance: BigInteger
    val destinationAmount: BigInteger
    when (asset) {
        TransferAsset.Sol -> {
            proposal = base
            balance = all[base.vault].lamports()
            destinationAmount = all[base.recipient].lamports()
        }
        is TransferAsset.Token -> {
            checkMint(all[asset.mint], asset)
            val destination = all[base.destination]
            proposal = base.copy(asset = asset.copy(createRecipientAccount = destination == null))
            balance = checkedToken(all[base.source], asset, base.vault)
            destinationAmount = destination?.let { checkedToken(it, asset, base.recipient) } ?: BigInteger.ZERO
        }
    }
    ensureTransfer(balance.toString() == draft.holding.raw && (expected == null || expected == proposal), CHANGED)
    ensureTransfer((destinationAmount + BigInteger(draft.amount)).bitLength() <= 64, "The recipient account can’t hold this amount.")
    return TransferState(draft, proposal, roster, all, destinationAmount)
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
    val amount = BigInteger(p.amountRaw)
    ensureTransfer(after[p.vault].native() && after[p.creator].native(), SIMULATION_STOP)
    val receiverIsPayer = p.recipient == p.creator && p.asset == TransferAsset.Sol
    val actorDelta = if (receiverIsPayer) amount else BigInteger.ZERO
    ensureTransfer(after[p.creator].lamports() == walletBalance + actorDelta - simulation.fee, SIMULATION_STOP)
    return when (val asset = p.asset) {
        TransferAsset.Sol -> {
            val expected = beforeDestination + amount - if (receiverIsPayer) simulation.fee else BigInteger.ZERO
            ensureTransfer(after[p.recipient].native() && after[p.recipient].lamports() == expected &&
                after[p.vault].lamports() == nativeBalance - amount, SIMULATION_STOP)
            ensureTransfer(after[p.vault].lamports() >= VAULT_RESERVE, INSUFFICIENT_RENT)
            BigInteger.ZERO
        }
        is TransferAsset.Token -> {
            val sourceAfter = checkedToken(after[p.source], asset, p.vault)
            val destinationAfter = checkedToken(after[p.destination], asset, p.recipient)
            ensureTransfer(sourceAfter == BigInteger(draft.holding.raw) - amount &&
                destinationAfter == beforeDestination + amount &&
                after[p.source].lamports() == accounts[p.source].lamports(), SIMULATION_STOP)
            val paid = nativeBalance - after[p.vault].lamports()
            if (requiresAta) {
                ensureTransfer(paid.signum() > 0 && paid == after[p.destination].lamports(), SIMULATION_STOP)
                ensureTransfer(after[p.vault].lamports() >= VAULT_RESERVE, INSUFFICIENT_RENT)
            } else ensureTransfer(paid.signum() == 0 && after[p.destination].lamports() == accounts[p.destination].lamports(),
                SIMULATION_STOP)
            paid
        }
    }
}

internal suspend fun TransferRpc.simulatedCost(state: TransferState, block: RecentHash): ProposalCost {
    val p = state.proposal
    val minSlot = maxOf(state.accounts.slot, block.slot)
    val inner = opensquadron.chaincore.tx.wire.SolanaWire.v0(p.creator, block.hash, p.innerInstructions())
    val vaultKeys = listOf(p.vault, p.source, p.destination, p.creator).distinct()
    val (a, b) = simulate(inner, vaultKeys, minSlot)
    val rent = state.checkVaultSimulation(a)
    ensureTransfer(state.checkVaultSimulation(b) == rent && a.accounts.sameState(b.accounts), STOP)
    val (first, second) = simulate(p.transaction(block.hash),
        listOf(p.multisig, p.creator, p.transactionAddress, p.proposalAddress), minSlot)
    val wallet = state.checkProposalSimulation(first)
    // Clock timestamps in proposal state may differ. Independently check all instructions, roles and debits.
    ensureTransfer(state.checkProposalSimulation(second) == wallet, STOP)
    return ProposalCost(wallet.first, wallet.second, rent)
}
