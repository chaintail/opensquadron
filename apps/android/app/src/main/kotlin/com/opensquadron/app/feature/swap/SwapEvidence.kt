package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.send.checkMint
import com.opensquadron.app.feature.send.checkedToken
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.lamports
import com.opensquadron.app.feature.send.multisigAccount
import java.math.BigInteger
import kotlin.math.abs
import kotlinx.serialization.json.jsonObject
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.LookupTable
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.SquadsPda

internal fun AccountInfo?.nativeAccount() = this != null && !executable &&
    owner.value == Programs.SYSTEM && dataB64.isEmpty()

internal data class SwapEvidence(
    val proposal: SwapProposal,
    val roster: MultisigAccount,
    val pinned: Accounts,
    val beforeDestination: BigInteger,
) {
    val order get() = proposal.quote.order

    fun checkUnchanged(other: SwapEvidence) {
        ensureTransfer(proposal.receipt == other.proposal.receipt && pinned.sameState(other.pinned) &&
            other.pinned.slot >= pinned.slot && other.roster == roster, CHANGED)
    }
}

internal fun Accounts.swapTable(key: String): AddressLookupTable {
    val row = requireNotNull(this[key])
    val decoded = LookupTables.decode(ContractJson.encodeToElement(row).jsonObject)
    val table = ContractJson.decode<LookupTable>("LookupTable", decoded.toString())
    ensureTransfer(table.address.value == key && table.deactivationSlot.value == "18446744073709551615" &&
        table.lastExtendedSlot < slot && table.addresses.isNotEmpty(),
        "A lookup table is unavailable or changing. Request a new quote.")
    return AddressLookupTable(key, table.addresses.map { it.value })
}

/** Pool prices may change. Recheck every extra account on each read, and pin all signing inputs. */
private fun Accounts.checkRoute(quote: SwapQuote) {
    val order = quote.order
    val adapters = if (quote.legs.any { it.venue == SwapVenue.BYREAL })
        setOf(Programs.TOKEN_2022, MEMO_PROGRAM) else emptySet()
    ensureTransfer(adapters.all { this[it]?.executable == true }, NO_ROUTE)
    val programs = setOf(Programs.SYSTEM, Programs.TOKEN, ATA_PROGRAM, JupiterSwap.PROGRAM) + adapters +
        quote.legs.map { it.venue.program }
    val writable = quote.instructions().flatMap { ix -> ix.accounts.filter { it.isWritable }.map { it.pubkey } }.toSet()
    ensureTransfer(this[JupiterSwap.PROGRAM]?.executable == true, NO_ROUTE)
    for (leg in quote.legs) {
        ensureTransfer(this[leg.venue.program]?.executable == true &&
            this[leg.pool]?.owner?.value == leg.venue.program && this[leg.pool]?.executable == false, NO_ROUTE)
    }
    for ((key, account) in entries) {
        if (account == null) continue
        ensureTransfer(!account.executable || (key in programs && key !in writable), NO_ROUTE)
        if (key in writable && key != order.source && key != order.destination &&
            account.owner.value in setOf(Programs.TOKEN, Programs.TOKEN_2022)) {
            val bytes = account.bytes()
            ensureTransfer(bytes.size >= 165 && Base58.encode(bytes.copyOfRange(32, 64)) != order.scope.vault, NO_ROUTE)
        }
    }
}

internal suspend fun TransferRpc.swapEvidence(
    quote: SwapQuote,
    minSlot: Long,
    expected: SwapReceipt? = null,
): SwapEvidence {
    val order = quote.order
    val scope = order.scope
    ensureTransfer(scope.endpoints == pair, CHANGED)
    val multisig = scope.multisig.value
    val vault = scope.vault
    val creator = scope.creator
    val first = if (expected == null) verified(listOf(multisig), minSlot) else null
    val index = expected?.index ?: (BigInteger(multisigAccount(first!![multisig], multisig).transactionIndex) +
        BigInteger.ONE).also { ensureTransfer(it.bitLength() <= 64, CHANGED) }.toString()
    val transaction = SquadsPda.transaction(multisig, index).pubkey
    val proposal = SquadsPda.proposal(multisig, index).pubkey
    val protected = listOf(multisig, creator, transaction, proposal)
    val pinned = protected + listOf(vault, order.sell.spl, order.buy.spl, order.source, order.destination) + quote.tables
    ensureTransfer(pinned.distinct().size == pinned.size, NO_ROUTE)
    val keys = pinned.toMutableSet()
    for (ix in quote.instructions()) {
        keys.add(ix.programId)
        for (meta in ix.accounts) {
            ensureTransfer(meta.pubkey !in protected && meta.pubkey !in quote.tables, NO_ROUTE)
            keys.add(meta.pubkey)
        }
    }
    ensureTransfer(keys.size <= 100, NO_ROUTE)
    val all = verified(keys.toList(), first?.slot ?: minSlot)
    quote.slot?.let { ensureTransfer(abs(all.slot - it) <= 75, STALE_ROUTE) }
    val roster = multisigAccount(all[multisig], multisig)
    ensureTransfer(BigInteger(roster.transactionIndex) + BigInteger.ONE == BigInteger(index) &&
        all[transaction] == null && all[proposal] == null,
        "Another proposal used this number. Check the latest proposals and refresh.")
    ensureTransfer(roster.members.singleOrNull { it.key == creator }?.let { it.permissions.mask and 1 != 0 } == true,
        SWAP_PERMISSION)
    ensureTransfer(all[creator].nativeAccount() && all[creator].lamports().signum() > 0,
        "The connected wallet needs SOL for fees and proposal rent.")
    ensureTransfer(all[vault].nativeAccount(), "The vault needs SOL for token account rent.")
    all.checkRoute(quote)
    all.checkPools(quote)
    val plan = SwapProposal(quote, index, quote.tables.map { all.swapTable(it) })
    ensureTransfer(expected == null || expected == plan.receipt, CHANGED)

    fun balance(asset: com.opensquadron.app.feature.assets.Holding, key: String): BigInteger {
        val token = asset.token()
        checkMint(all[token.mint], token)
        val account = all[key]
        if (asset.mint == "SOL") {
            ensureTransfer(account == null,
                "This vault already has a wrapped SOL account. A native SOL route would close it.")
            return all[vault].lamports()
        }
        if (account == null) return BigInteger.ZERO
        return checkedToken(account, token, vault)
    }
    val sell = balance(order.sell, order.source)
    val buy = balance(order.buy, order.destination)
    ensureTransfer(sell.toString() == order.sell.raw && sell >= BigInteger(order.amount), CHANGED)
    ensureTransfer((buy + BigInteger(quote.outRaw)).bitLength() <= 64, NO_ROUTE)
    if (all[order.destination] == null) {
        ensureTransfer(quote.setup.any { it.programId.value == ATA_PROGRAM && it.keys[1].pubkey.value == order.destination },
            "The destination account is missing. Request a new quote.")
    }
    return SwapEvidence(plan, roster, Accounts(all.slot, pinned.associateWith { all[it] }), buy)
}
