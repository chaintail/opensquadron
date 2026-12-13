package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.positions.JupMarket
import com.opensquadron.app.feature.sign.PaymentReview
import com.opensquadron.app.feature.sign.paymentUnit
import java.util.Base64
import kotlinx.serialization.json.*
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.phoenix.PhoenixDecoder
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.SquadsPda

/** This projection is shared by detail, search and files. Keep only public, typed terms.
 * Never serialize an instruction, a free-form setup description, a memo or a symbol. */
internal data class OrderedActions(
    val title: String,
    val kinds: Set<EntryKind>,
    val entries: List<JsonObject>,
    val linkedDeposit: ActivityAmount?,
) {
    val category = kinds.singleOrNull() ?: EntryKind.Other
    val markets = entries.mapNotNull { it.field("market") }.distinct()
    val transfersOnly get() = kinds == setOf(EntryKind.Transfer)

    fun matches(term: String): Boolean {
        val numeric = number.matches(term)
        fun find(field: String, value: JsonElement): Boolean {
            if (value is JsonObject) return value.any { find(it.key, it.value) }
            val text = (value as? JsonPrimitive)?.contentOrNull ?: return false
            return when (field) {
                "position", "decimals" -> false
                "from", "to", "account", "program", "mint", "rent_recipient" -> !numeric && term in text
                "notional_usd", "size_base", "limit_price", "amount", "raw_amount" -> text == term
                else -> !numeric && text.contains(term, ignoreCase = true)
            }
        }
        return entries.any { find("", it) }
    }
}

internal fun JsonObject.field(key: String): String? = this[key]?.jsonPrimitive?.contentOrNull

private val number = Regex("[0-9]+(?:\\.[0-9]+)?")
private val publicName = Regex("[a-zA-Z0-9][a-zA-Z0-9_./ +()-]{0,79}")
private fun String.safeName() = takeIf(publicName::matches)
private fun String.checkedKey() = takeIf { length in 32..44 && runCatching { Base58.address(it) }.isSuccess }
private fun Exact?.figure() = this?.value?.takeIf { it.length <= 276 && number.matches(it) }
private fun Exact?.positive() = figure()?.takeIf { text -> text.any { it in '1'..'9' } }
private fun Enum<*>.code() = this.name.removePrefix("V_")

private fun quantity(asset: AssetRef, amount: Exact): JsonObject = buildJsonObject {
    val mint = if (asset.mint.value == "SOL") "SOL" else asset.mint.value.checkedKey()
    val decimals = asset.decimals.takeIf { it in 0L..255L }?.toString()
    val market = JupMarket.entries.firstOrNull { it.mint == mint }
    val unit = when {
        mint == null || decimals == null -> null
        market == null -> asset.paymentUnit()
        market.decimals.toLong() != asset.decimals -> "unverified units"
        market == JupMarket.SOL -> "WSOL"
        else -> market.symbol
    }
    val raw = if (unit == null || unit == "unverified units" || amount.figure() == null) null
        else runCatching { asset.amount(amount, "Instruction amount").raw.toString() }.getOrNull()
    put("mint", mint)
    put("decimals", decimals)
    put("asset", unit)
    put("amount", amount.figure())
    put("raw_amount", raw)
}

private fun JsonObjectBuilder.order(
    venue: VenueId, account: Address, market: String, side: Side, notional: Exact?, base: Exact?, limit: Exact,
    settle: SettleMode, collateral: JsonObject?, other: Address?, otherSide: Side?,
) {
    put("venue", venue.code())
    put("account", account.value.checkedKey())
    put("market", market.safeName())
    put("side", side.code())
    put("notional_usd", notional.positive())
    put("size_base", base.positive())
    put("limit_price", limit.positive())
    put("settle", settle.code())
    put("collateral", collateral ?: JsonNull)
    put("counterparty", if (other == null) JsonNull else buildJsonObject {
        put("account", other.value.checkedKey())
        put("side", otherSide?.code())
    })
}

private fun DecodedAction.recordAction(index: Int, linked: Boolean) = buildJsonObject {
    put("position", (index + 1).toString())
    when (val a = this@recordAction) {
        is DecodedActionPerpOpen -> {
            put("kind", "perp.open")
            order(a.venue, a.account, a.market, a.side, a.sizeUsd, a.sizeBase, a.limitPrice, a.settle,
                a.collateral?.takeIf { it.amount.positive() != null }?.let { quantity(it.asset, it.amount) },
                a.counterparty?.account, a.counterparty?.side)
        }
        is DecodedActionPerpClose -> {
            put("kind", "perp.close")
            order(a.venue, a.account, a.market, a.side, a.sizeUsd, a.sizeBase, a.limitPrice, a.settle,
                a.collateral?.takeIf { it.amount.positive() != null }?.let { quantity(it.asset, it.amount) },
                a.counterparty?.account, a.counterparty?.side)
        }
        is DecodedActionPerpCollateral -> {
            put("kind", "perp.collateral")
            put("venue", a.venue.code())
            put("account", a.account.value.checkedKey())
            put("direction", a.direction.code())
            put("quantity", quantity(a.asset, a.amount))
            put("stage", if (linked) "deposit" else null)
        }
        is DecodedActionPerpAccount -> {
            put("kind", "perp.account")
            put("venue", a.venue.code())
            put("account", a.account.value.checkedKey())
            put("operation", a.op.code())
            put("rent_recipient", a.rentRecipient?.value?.checkedKey())
        }
        is DecodedActionTransfer -> {
            put("kind", "transfer")
            put("from", a.from.value.checkedKey())
            put("to", a.to.value.checkedKey())
            put("quantity", quantity(a.asset, a.amount))
        }
        is DecodedActionSwap -> {
            put("kind", "swap")
            put("route", a.route.safeName())
            put("input", quantity(a.sell, a.sellAmount))
            put("minimum_output", quantity(a.buy, a.minBuyAmount))
        }
        is DecodedActionConfig -> {
            put("kind", "config")
            put("operation", a.op.code())
        }
        is DecodedActionTokenAuthority -> {
            put("kind", "token.authority")
            put("operation", a.op.code())
            put("account", a.account.value.checkedKey())
            put("to", a.to?.value?.checkedKey())
        }
        is DecodedActionSystemTakeover -> {
            put("kind", "system.takeover")
            put("operation", a.op.code())
            put("account", a.account.value.checkedKey())
            put("to", a.to?.value?.checkedKey())
        }
        is DecodedActionUnknown -> {
            put("kind", "unknown")
            put("program", a.programId.value.checkedKey())
        }
        is DecodedActionAccountCreate -> put("kind", "account.create")
        is DecodedActionTokenAccountCreate -> put("kind", "token.account.create")
        is DecodedActionComputeBudget -> put("kind", "compute.budget")
        is DecodedActionMemo -> put("kind", "memo")
    }
}

private fun DecodedAction.category(): EntryKind? = when (this) {
    is DecodedActionAccountCreate, is DecodedActionTokenAccountCreate, is DecodedActionComputeBudget, is DecodedActionMemo -> null
    is DecodedActionTransfer -> EntryKind.Transfer
    is DecodedActionSwap -> EntryKind.Swap
    is DecodedActionPerpOpen, is DecodedActionPerpClose, is DecodedActionPerpCollateral, is DecodedActionPerpAccount -> EntryKind.Position
    is DecodedActionConfig -> EntryKind.Settings
    else -> EntryKind.Other
}

internal fun ProposalView.orderedActions(payments: PaymentReview?): OrderedActions? {
    if (kind == ProposalViewKind.V_batch) return null
    val main = actions.filter { it.category() != null }
    val needsBreakdown = main.size > 1 && main.any { it !is DecodedActionTransfer }
    if (!needsBreakdown && (payments == null || payments.totalRaw != null)) return null
    val deposit = linkedDeposit()
    val unknown = main.count { it is DecodedActionUnknown }
    val title = when {
        deposit != null -> "Phoenix collateral deposit and order"
        main.all { it is DecodedActionPerpOpen || it is DecodedActionPerpClose } -> "${main.size} position orders"
        main.all { it is DecodedActionConfig } -> "${main.size} settings changes"
        else -> "${main.size} actions" + if (unknown > 0) " · $unknown unrecognized" else ""
    }
    return OrderedActions(title, main.mapNotNull { it.category() }.toSet(),
        actions.mapIndexed { i, a -> a.recordAction(i, deposit != null) }, deposit)
}

/** The native sequence decoder collapses Ember conversion and Phoenix deposit into one
 * action. Recheck the exact compact message before using that collateral as the sole figure. */
private fun ProposalView.linkedDeposit(): ActivityAmount? {
    if (kind != ProposalViewKind.V_vault || !read.match || flags.isNotEmpty() ||
        actions.size != 3 || actions[0] !is DecodedActionTokenAccountCreate) return null
    val deposit = actions[1] as? DecodedActionPerpCollateral ?: return null
    val order = actions[2] as? DecodedActionPerpOpen ?: return null
    val vaultId = vaultIndex?.takeIf { it in 0L..255L } ?: return null
    val encoded = innerMessageB64 ?: return null
    if (deposit.direction != DecodedActionPerpCollateralDirection.V_deposit ||
        deposit.venue != VenueId.V_phoenix || order.venue != VenueId.V_phoenix ||
        deposit.amount.positive() == null || deposit.asset != PhoenixDecoder.USDC_ASSET ||
        order.account != deposit.account || order.collateral != null || order.counterparty != null) return null
    return runCatching {
        require(status == ProposalStatus.V_executed && read.endpoints.distinct().size == 2)
        require(SquadsPda.transaction(multisig.value, index.value).pubkey == pdas.transaction.value)
        require(SquadsPda.proposal(multisig.value, index.value).pubkey == pdas.proposal.value)
        require(listOf(multisig, pdas.transaction, pdas.proposal).all { address ->
            read.accounts.count { it.address == address } == 1
        })
        val vault = SquadsPda.vault(multisig.value, vaultId.toInt()).pubkey
        require(PhoenixDecoder.traderAddress(vault) == deposit.account.value)
        val bytes = Base64.getDecoder().decode(encoded)
        val instructions = StoredMessages.decompile(bytes, encoding = StoredMessages.Encoding.COMPACT)
        require(instructions.size == 4)
        require(instructions[0].keys[0].pubkey.value == vault && instructions[0].keys[2].pubkey.value == vault &&
            instructions[0].keys[3].pubkey.value == PhoenixDecoder.CANONICAL_MINT &&
            instructions[1].keys[0].pubkey.value == vault && instructions[2].keys[3].pubkey.value == vault &&
            instructions[3].keys[3].pubkey.value == vault)
        val verified = PhoenixDecoder.decodeInstructions(instructions)
        // Display text for setup can use a mint address or a decoded symbol. Its account
        // positions were checked above. Require the typed deposit and order to match exactly.
        require(verified.flags.isEmpty() && verified.actions.first() is DecodedActionTokenAccountCreate &&
            verified.actions.drop(1) == actions.drop(1))
        deposit.asset.amount(deposit.amount, "Collateral")
    }.getOrNull()
}
