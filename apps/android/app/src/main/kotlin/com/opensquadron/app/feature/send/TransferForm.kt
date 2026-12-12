package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.SquadsPda

internal val VAULT_RESERVE = BigInteger("890880")
internal const val MAX_QUOTE_AGE_MS = 60_000L

internal data class SendScope(
    val multisig: Address,
    val vaultIndex: Int,
    val creator: Address,
    val endpoints: EndpointPair,
) {
    val vault = vaultAddress(multisig, vaultIndex)
}

/** A controlled, non-sensitive explanation suitable for rendering. Never expose RPC error bodies. */
internal class SendStop(val detail: String) : IllegalStateException(detail)

internal fun ensureTransfer(condition: Boolean, detail: String) {
    if (!condition) throw SendStop(detail)
}

internal const val CHANGED = "The account details changed. Refresh balances and review again."
internal const val EXPIRED = "This review expired. Check the transfer again for a fresh fee and simulation."
internal const val UNAVAILABLE = "Both providers must be available. Check the endpoints and try again."
internal const val NOT_INITIATOR = "This wallet can’t propose transfers for this squadron."
internal const val INVALID_RECIPIENT = "Enter a Solana wallet or vault address."
internal const val UNSUPPORTED_TOKEN = "This token or account needs additional instructions that Send can’t verify."
internal const val INSUFFICIENT = "The vault doesn’t have enough available funds."
internal const val INSUFFICIENT_RENT = "The vault needs more SOL for account rent."
internal const val SIMULATION_STOP = "The simulation didn’t confirm this transfer. Check balances and try again."

internal fun parseRecipient(text: String): Address? {
    val raw = text.trim()
    if (raw.length !in 32..44 || raw in setOf(
            Programs.SYSTEM, Programs.TOKEN, Programs.TOKEN_2022, SquadsPda.PROGRAM_ID,
            "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
        )
    ) return null
    return AppLinks.parseAddress(raw)
}

internal fun spendable(holding: Holding): BigInteger {
    val balance = BigInteger(holding.raw)
    return if (holding.mint == "SOL") balance.subtract(VAULT_RESERVE).max(BigInteger.ZERO) else balance
}

internal fun shortcut(holding: Holding, percent: Int): String {
    require(percent in setOf(25, 50, 100))
    val part = spendable(holding).multiply(BigInteger.valueOf(percent.toLong())).divide(BigInteger.valueOf(100))
    return Fmt.rawToExact(part.toString(), holding.decimals)
}

/** No currency symbols, grouping, signs, hidden characters, exponent notation or implicit rounding. */
internal fun parseAmount(text: String, holding: Holding): String {
    ensureTransfer(text.length <= 276 && text.matches(Regex("(0|[1-9][0-9]{0,19})([.][0-9]+)?")),
        "Use digits and a decimal point for the amount.")
    val fraction = text.substringAfter('.', "")
    ensureTransfer(fraction.length <= holding.decimals, "Use at most ${holding.decimals} decimal places.")
    val value = BigInteger(text.substringBefore('.') + fraction.padEnd(holding.decimals, '0'))
    ensureTransfer(value.signum() > 0, "Enter an amount above zero.")
    ensureTransfer(value.bitLength() <= 64 && value <= spendable(holding), INSUFFICIENT)
    return value.toString()
}

internal data class TransferDraft(
    val scope: SendScope,
    val holding: Holding,
    val amount: String,
    val recipient: Address,
    val memo: String?,
) {
    init {
        ensureTransfer(holding.vault == scope.vaultIndex && !holding.frozen && holding.decimals in 0..255, CHANGED)
        ensureTransfer(holding.mint != "SOL" || (holding.decimals == 9 && !holding.token2022), CHANGED)
        ensureTransfer(parseRecipient(recipient.value) == recipient && recipient != scope.multisig &&
            recipient != scope.vault && recipient.value != holding.mint, "Choose another recipient.")
        ensureTransfer(amount.matches(Regex("[1-9][0-9]{0,19}")) && BigInteger(amount).bitLength() <= 64 &&
            BigInteger(amount) <= spendable(holding), INSUFFICIENT)
        if (memo != null) {
            val bytes = memo.toByteArray(Charsets.UTF_8)
            ensureTransfer(memo.isNotBlank() && memo.trim() == memo && bytes.size <= TransferProposal.MAX_MEMO_BYTES &&
                memo.none { it.isISOControl() || it.category == CharCategory.FORMAT } &&
                bytes.toString(Charsets.UTF_8) == memo, "Use a short, single-line memo up to 120 bytes.")
        }
    }
    val exact get() = Fmt.rawToExact(amount, holding.decimals)
    val after get() = Fmt.rawToExact((BigInteger(holding.raw) - BigInteger(amount)).toString(), holding.decimals)
    val program get() = if (holding.token2022) CreateBuilder.TOKEN_2022_PROGRAM else CreateBuilder.TOKEN_PROGRAM
}

internal fun formDraft(scope: SendScope, holding: Holding, text: String, recipient: String, memo: String) =
    TransferDraft(scope, holding, parseAmount(text, holding), parseRecipient(recipient) ?: throw SendStop(INVALID_RECIPIENT),
        memo.trim().takeIf { it.isNotEmpty() })
