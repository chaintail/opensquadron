package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.AdditionalPayments
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferLine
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

/** Preserve the immutable site request binding while independently deriving account setup. */
internal fun AdditionalPayments.withVerifiedLines(lines: List<TransferLine>) =
    mixedRequest?.let { AdditionalPayments.importedMixed(lines, it, repeatedRequest != null) }
        ?: repeatedRequest?.let { AdditionalPayments.importedRepeats(lines, it) }
        ?: AdditionalPayments(lines)

internal data class TransferDraft(
    val scope: SendScope,
    val holding: Holding,
    val amount: String,
    val recipient: Address,
    val memo: String?,
    val additional: AdditionalPayments? = null,
    val lookups: TransferLookups? = null,
) {
    init {
        ensureTransfer(holding.vault == scope.vaultIndex && !holding.frozen && holding.decimals in 0..255, CHANGED)
        ensureTransfer(holding.mint != "SOL" || (holding.decimals == 9 && !holding.token2022), CHANGED)
        ensureTransfer(amount.matches(Regex("[1-9][0-9]{0,19}")) && BigInteger(amount).bitLength() <= 64, INSUFFICIENT)
        val recipients = listOf(recipient.value) + additional?.lines.orEmpty().map { it.recipient }
        val repeats = recipients.distinct().size != recipients.size
        ensureTransfer(repeats == (additional?.repeatedRequest != null) && (!repeats || memo == null), DUPLICATE)
        ensureTransfer(additional?.requestHash == null || memo == null, CHANGED)
        if (lookups != null) {
            ensureTransfer(memo == null && (additional?.requestHash == null || additional.requestHash == lookups.requestHash), CHANGED)
        }
        ensureTransfer(recipients.all { address ->
            parseRecipient(address)?.value == address && address != scope.multisig.value &&
                address != scope.vault.value && address != holding.mint
        }, "Choose a different recipient. Check each address against the source vault and mint.")
        ensureTransfer(additional?.lines.orEmpty().none { it.createRecipientAccount }, CHANGED)
        ensureTransfer(totalRaw.bitLength() <= 64 && totalRaw <= spendable(holding),
            if (additional?.mixedRequest == null) INSUFFICIENT else "The combined payments exceed the available balance for ${holding.mint}.")
        if (memo != null) {
            val bytes = memo.toByteArray(Charsets.UTF_8)
            ensureTransfer(memo.isNotBlank() && memo.trim() == memo && bytes.size <= TransferProposal.MAX_MEMO_BYTES &&
                memo.none { it.isISOControl() || it.category == CharCategory.FORMAT } &&
                bytes.toString(Charsets.UTF_8) == memo, "Use a short, single-line memo up to 120 bytes.")
        }
    }
    // The first holding is the manual form's unit. Other imported units have their own paired balances.
    val totalRaw get() = additional?.lines.orEmpty().filter { it.alternateAsset == null }
        .fold(BigInteger(amount)) { sum, line -> sum + BigInteger(line.amountRaw) }
    val exact get() = Fmt.rawToExact(totalRaw.toString(), holding.decimals)
    val after get() = Fmt.rawToExact((BigInteger(holding.raw) - totalRaw).toString(), holding.decimals)
    val program get() = if (holding.token2022) CreateBuilder.TOKEN_2022_PROGRAM else CreateBuilder.TOKEN_PROGRAM
}

internal const val DUPLICATE = "This address appears twice. Combine the amounts or choose a different recipient."

internal data class PaymentFields(val recipient: String = "", val amount: String = "", val id: Long = 0)

internal fun formDraft(
    scope: SendScope, holding: Holding, text: String, recipient: String, memo: String,
    extra: List<PaymentFields> = emptyList(),
): TransferDraft {
    ensureTransfer(extra.size < TransferProposal.MAX_RECIPIENTS, "Use up to four recipients per proposal.")
    val address = parseRecipient(recipient) ?: throw SendStop(INVALID_RECIPIENT)
    val first = parseAmount(text, holding)
    val lines = extra.mapIndexed { i, fields ->
        try {
            val owner = parseRecipient(fields.recipient) ?: throw SendStop(INVALID_RECIPIENT)
            TransferLine(owner.value, parseAmount(fields.amount, holding))
        } catch (failure: SendStop) {
            throw SendStop("Recipient ${i + 2} · ${failure.detail}")
        }
    }
    return TransferDraft(scope, holding, first, address, memo.trim().takeIf { it.isNotEmpty() },
        lines.takeIf { it.isNotEmpty() }?.let(::AdditionalPayments))
}
