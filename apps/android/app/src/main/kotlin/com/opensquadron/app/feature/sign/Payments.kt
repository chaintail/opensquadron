package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.swap.WRAPPED_SOL
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.DecodedAction
import opensquadron.chaincore.model.DecodedActionTransfer

/** An instruction's destination is an account. A memo or setup description cannot establish its owner. */
internal data class PaymentReview(
    val lines: List<DecodedActionTransfer>,
    val heading: String?,
    val otherActions: Int,
    val repeated: Boolean,
    val totalRaw: BigInteger?,
    val notes: List<String>,
) {
    val totalExact get() = totalRaw?.let { Fmt.rawToExact(it.toString(), lines.first().asset.decimals.toInt()) }
    val needsCare get() = repeated || totalRaw == null
}

private fun AssetRef.trustedDecimals(): Long? = when (mint.value) {
    "SOL", WRAPPED_SOL -> 9L
    USD_COIN -> 6L
    else -> null
}

internal fun AssetRef.paymentUnit(): String = when {
    trustedDecimals()?.let { it != decimals } == true -> "unverified units"
    mint.value == "SOL" -> "SOL"
    mint.value == WRAPPED_SOL -> "WSOL"
    mint.value == USD_COIN -> "USDC"
    else -> Fmt.shortKey(mint.value)
}

private fun DecodedActionTransfer.displayLine() = copy(asset = asset.copy(symbol = asset.paymentUnit()))

internal fun DecodedAction.forDisplay(): DecodedAction = when (this) {
    is DecodedActionTransfer -> displayLine()
    else -> this
}

private fun DecodedActionTransfer.checkedAmount(): BigInteger? {
    val text = amount.value
    if (text.length > 276 || text.startsWith('-') || asset.decimals !in 0..255L ||
        asset.trustedDecimals()?.let { it != asset.decimals } == true) return null
    val decimals = asset.decimals.toInt()
    val fraction = text.substringAfter('.', "").trimEnd('0')
    if (fraction.length > decimals) return null
    val raw = (text.substringBefore('.') + fraction.padEnd(decimals, '0')).toBigInteger()
    return raw.takeIf { it.bitLength() <= 64 }
}

private val paymentSetup = setOf("compute.budget", "token.account.create", "memo")

/** Compute gross outgoing principal in integer base units. Token-account rent stays separate. */
internal fun paymentReview(actions: List<DecodedAction>): PaymentReview? {
    val lines = actions.filterIsInstance<DecodedActionTransfer>().map { it.displayLine() }
    val first = lines.firstOrNull() ?: return null
    val others = actions.count { it !is DecodedActionTransfer && it.kind !in paymentSetup }
    val destinations = lines.map { it.to }.distinct().size
    val repeated = destinations < lines.size
    val count = if (lines.size == 1) "1 transfer" else "${lines.size} transfers"
    val heading = when {
        others > 0 -> "$count and $others other " + if (others == 1) "action" else "actions"
        lines.size == 1 -> null
        repeated -> "$count to $destinations " + if (destinations == 1) "account" else "accounts"
        lines.all { it.asset.mint.value == "SOL" } -> "Send to $destinations addresses"
        else -> "Send to $destinations accounts"
    }
    val notes = mutableListOf<String>()
    if (repeated) notes.add("A destination appears more than once. Check each payment.")
    val amounts = lines.mapNotNull { it.checkedAmount() }
    val problem = when {
        others > 0 -> "Additional actions can change the vault balance. Review every instruction."
        lines.any { it.asset.mint != first.asset.mint || it.asset.decimals != first.asset.decimals } ->
            "These transfers use different tokens or decimal settings. Review each amount separately."
        lines.any { it.from != first.from || it.to == it.from } ->
            "These transfers use different sources or return funds to the source. Check each account."
        amounts.size != lines.size -> "The amounts could not be verified at their stated precision."
        else -> null
    }
    val sum = if (problem != null) {
        notes.add(problem)
        null
    } else amounts.fold(BigInteger.ZERO) { a, b -> a + b }
    if (actions.any { it.kind == "token.account.create" }) notes.add("Account creation may require additional SOL for rent.")
    if (lines.any { it.asset.trustedDecimals() == null }) {
        notes.add("Unrecognized token. Compare the full mint address with a trusted record.")
    }
    if (lines.any { it.asset.mint.value != "SOL" }) {
        notes.add("Check each destination token account. The transfer does not identify its owner.")
    }
    return PaymentReview(lines, heading, others, repeated, sum, notes)
}
