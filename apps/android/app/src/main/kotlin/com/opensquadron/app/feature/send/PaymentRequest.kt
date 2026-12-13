package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.PaymentAmount
import com.opensquadron.app.feature.assets.PaymentAsset
import com.opensquadron.app.feature.assets.SourceState
import com.opensquadron.app.feature.squadrons.MAX_RECIPIENT_TEXT
import java.net.URLDecoder
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferAsset

internal const val SIMPLE_REQUEST = "Use a Solana address or a simple Solana Pay transfer request."
internal const val REQUEST_CHANGED = "The source changed. Refresh the vault and check the request again."

internal sealed interface RecipientInput {
    class Plain(val address: Address) : RecipientInput
    class Request(
        val recipient: Address,
        val asset: PaymentAsset,
        val amount: PaymentAmount?,
        val label: String?,
        val message: String?,
    ) : RecipientInput
    class Invalid(val problem: String) : RecipientInput
}

private val scheme = Regex("[sS][oO][lL][aA][nN][aA]:")
private val unsafe = Regex("""[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]""")
private val escapeError = Regex("%(?![a-fA-F0-9]{2})")

internal fun mentionsPayment(text: String) = scheme.containsMatchIn(text)

private fun requesterText(value: String, limit: Int): String? {
    if (escapeError.containsMatchIn(value)) return null
    val result = try { URLDecoder.decode(value, "UTF-8") } catch (_: IllegalArgumentException) { return null }
    return result.takeIf { it.isNotBlank() && it.length <= limit && !unsafe.containsMatchIn(it) }
}

/** Pure text only. Never resolve a URI, infer another mint, or strip unrecognized terms. */
internal fun captureRecipient(input: String, qr: Boolean = false): RecipientInput {
    fun invalid(reason: String = SIMPLE_REQUEST) = RecipientInput.Invalid(reason)
    if (input.length !in 1..MAX_RECIPIENT_TEXT) return invalid()
    val text = input.trim(' ', '\n', '\r', '\t')
    if (text != text.trim()) return invalid()
    if (scheme.find(text)?.range?.first != 0) {
        val key = if (qr) parseRawRecipient(input) else parseRecipient(text)
        return key?.let { RecipientInput.Plain(it) } ?: invalid()
    }
    val body = text.substring(7)
    if (body.any { it.isWhitespace() || it == '#' || it == '\\' } || unsafe.containsMatchIn(body)) return invalid()
    val recipient = parseRawRecipient(body.substringBefore('?')) ?: return invalid()
    if ('?' !in body) return RecipientInput.Plain(recipient)
    val seen = mutableSetOf<String>()
    var asset = PaymentAsset.SOL
    var amountText: String? = null
    var label: String? = null
    var message: String? = null
    for (field in body.substringAfter('?').split('&')) {
        val key = field.substringBefore('=')
        val value = field.substringAfter('=', "")
        if (key.isEmpty() || value.isEmpty() || !seen.add(key)) return invalid("Check for empty or repeated fields.")
        when (key) {
            "amount" -> amountText = value
            "spl-token" -> asset = PaymentAsset.entries.singleOrNull {
                it != PaymentAsset.SOL && it.mint == value && it.mint != recipient.value
            } ?: return invalid("Use a request for SOL, USDC or USDT on Solana mainnet.")
            "label" -> label = requesterText(value, 80) ?: return invalid()
            "message" -> message = requesterText(value, 240) ?: return invalid()
            "memo", "reference" -> return invalid("Send can’t import requests with a memo or reference.")
            else -> return invalid("Ask for a simple transfer without extra instructions.")
        }
    }
    val amount = amountText?.let { PaymentAmount.parse(it, asset) ?: return invalid(
        "Check the ${asset.name} amount. Use a positive value with up to ${asset.decimals} decimal places.") }
    return RecipientInput.Request(recipient, asset, amount, label, message)
}

/** Only non-note terms reach editable form state. No request metadata enters TransferDraft. */
internal class PaymentOrigin(
    val lineId: Long,
    val source: Holding,
    val recipient: String,
    val amount: String,
    private val scope: SendScope,
    private val slot: Long,
    private val floor: Long,
) {
    fun current(reloaded: SendBalances): Boolean {
        if (scope != reloaded.mainnetScope || reloaded.minSlot < floor ||
            reloaded.assets.singleOrNull { it.mint == source.mint } != source) return false
        val verified = if (source.mint == "SOL") reloaded.nativeSlot
            else reloaded.sources[source.mint]?.takeIf { it.state == SourceState.Available }?.verifiedSlot ?: return false
        return verified in slot..reloaded.minSlot
    }
}

internal class PaymentOffer private constructor(
    val request: RecipientInput.Request,
    val scope: SendScope,
    val balances: SendBalances,
    val fields: SendFields,
    val holding: Holding,
    val source: String,
) {
    private val sourceSlot = balances.sources[holding.mint]?.verifiedSlot ?: balances.nativeSlot
    val replaces = fields.lines.single().let { it.recipient.isNotEmpty() || it.amount.isNotEmpty() }

    /** The caller reloaded the app-selected scope after an explicit tap. Do not switch to a
     * different balance, program or source, even if a smaller request could still be funded. */
    fun copyAfter(fresh: SendBalances): SendFields {
        ensureTransfer(fresh !== balances && fresh.minSlot >= balances.minSlot &&
            fresh.assets.singleOrNull { it.mint == holding.mint } == holding, REQUEST_CHANGED)
        val current = check(request, scope, fresh, fields, holding)
        ensureTransfer(current.source == source && current.sourceSlot >= sourceSlot, REQUEST_CHANGED)
        val recipient = request.recipient.value
        val amount = request.amount?.exact.orEmpty()
        val line = fields.lines.single().copy(recipient = recipient, amount = amount)
        val origin = PaymentOrigin(line.id, holding, recipient, amount, scope, current.sourceSlot, fresh.minSlot)
        return fields.copy(lines = listOf(line), payment = origin)
    }

    companion object {
        fun check(
            request: RecipientInput.Request,
            scope: SendScope,
            balances: SendBalances,
            fields: SendFields,
            holding: Holding,
        ): PaymentOffer {
            val asset = request.asset
            ensureTransfer(fields.lines.size == 1, "Solana Pay needs a single recipient. Your list hasn’t changed.")
            ensureTransfer(balances.mainnetScope == scope && balances.nativeSlot in 1L..balances.minSlot &&
                fields.mint == holding.mint && holding.vault == scope.vaultIndex &&
                balances.assets.singleOrNull { it.mint == fields.mint } == holding, REQUEST_CHANGED)
            ensureTransfer(asset.mint == fields.mint, "This request needs ${asset.name}. Choose that asset and try again.")
            ensureTransfer(!holding.frozen && !holding.token2022 && holding.decimals == asset.decimals &&
                spendable(holding).signum() > 0, REQUEST_CHANGED)
            val source = if (asset == PaymentAsset.SOL) {
                ensureTransfer(asset.mint !in balances.sources && request.recipient != scope.creator,
                    "Choose a recipient other than the wallet paying the fee.")
                scope.vault.value
            } else {
                val token = TransferAsset.Token(asset.mint, asset.decimals, Programs.TOKEN, false)
                val expected = token.associatedAddress(scope.vault.value)
                val evidence = balances.sources[asset.mint] ?: throw SendStop(REQUEST_CHANGED)
                ensureTransfer(evidence.state == SourceState.Available && evidence.vault == scope.vault &&
                    evidence.mint == asset.mint && evidence.decimals == asset.decimals &&
                    evidence.program == token.program && evidence.associated?.value == expected &&
                    evidence.source?.raw?.toString() == holding.raw && evidence.verifiedSlot in 1L..balances.minSlot,
                    REQUEST_CHANGED)
                expected
            }
            ensureTransfer(request.recipient.value !in setOf(scope.vault.value, scope.multisig.value, asset.mint, source) &&
                parseRawRecipient(request.recipient.value) == request.recipient,
                "Check the recipient. Use another wallet or vault.")
            request.amount?.let {
                ensureTransfer(parseAmount(it.exact, holding) == it.raw, REQUEST_CHANGED)
            }
            return PaymentOffer(request, scope, balances, fields, holding, source)
        }
    }
}
