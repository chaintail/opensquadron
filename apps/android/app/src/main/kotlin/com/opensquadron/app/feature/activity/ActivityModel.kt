package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.sign.PaymentReview
import com.opensquadron.app.feature.sign.SignRules
import com.opensquadron.app.feature.sign.paymentReview
import com.opensquadron.app.feature.swap.WRAPPED_SOL
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58

internal enum class ActivityTab(val title: String) { Proposals("Proposals"), Funds("Funds"), Squadron("Squadron") }

internal data class ActivityScope(
    val squadron: Address,
    val tab: ActivityTab = ActivityTab.Proposals,
    val vault: Int = 0,
    val mint: String = "SOL",
) {
    init {
        Base58.address(squadron.value)
        require(vault in 0..255)
        require(tab == ActivityTab.Funds || (vault == 0 && mint == "SOL"))
        if (mint != "SOL") Base58.address(mint)
    }
}

internal enum class EntryKind(val title: String, val code: String) {
    Transfer("Transfers", "send"), Swap("Swaps", "swap"), Position("Positions", "hedge"),
    Settings("Settings", "settings"), Other("Other", "other"), Transaction("Transactions", "transaction"),
}

internal enum class EntryStatus(val title: String) { Executed("Executed"), Finalized("Finalized"), Failed("Failed") }

internal fun units(raw: String): BigInteger {
    require(raw.length in 1..20 && (raw.length == 1 || raw.first() != '0') && raw.all { it in '0'..'9' })
    return raw.toBigInteger().also { require(it.bitLength() <= 64) }
}

internal data class ActivityAmount(
    val mint: String,
    val decimals: Int,
    val raw: BigInteger,
    val role: String,
) {
    init {
        // At most 255 compact instructions, each bounded by u64.
        val bits = if (role == "Transfer total" && raw.signum() >= 0) 72 else 64
        require(raw.abs().bitLength() <= bits && decimals in 0..255)
        if (mint != "SOL") Base58.address(mint)
        require(mint != "SOL" || decimals == 9)
        require(mint != USD_COIN || decimals == 6)
    }

    val asset get() = when (mint) {
        "SOL" -> "SOL"
        USD_COIN -> "USDC"
        WRAPPED_SOL -> if (decimals == 9) "WSOL" else Fmt.shortKey(mint)
        else -> Fmt.shortKey(mint)
    }
    val exact get() = (if (raw.signum() < 0) "-" else "") + Fmt.rawToExact(raw.abs().toString(), decimals)
    val display get() = "$exact $asset"
}

/** Exact decimal input, bounded before conversion. A size or limit price is never a transfer. */
internal fun AssetRef.amount(value: Exact, role: String): ActivityAmount {
    val text = value.value
    require(decimals in 0L..255L && text.length <= 276 && !text.startsWith('-'))
    val fraction = text.substringAfter('.', "").trimEnd('0')
    require(fraction.length <= decimals)
    val integer = (text.substringBefore('.') + fraction.padEnd(decimals.toInt(), '0')).trimStart('0').ifEmpty { "0" }
    return ActivityAmount(mint.value, decimals.toInt(), units(integer), role)
}

internal data class ActivityLine(
    val squadron: Address,
    val title: String,
    val kind: EntryKind,
    val status: EntryStatus,
    val at: Long?,
    val vault: Int?,
    val amount: ActivityAmount?,
    val proposal: ProposalTarget? = null,
    val creator: Address? = null,
    val source: Address? = null,
    val recipient: Address? = null,
    val keeper: Boolean = false,
    val actionCount: Int = 0,
    val incomplete: Boolean = false,
    val entry: HistoryEntry? = null,
    val detail: HistoryDetail? = null,
    val detailUnavailable: Boolean = false,
    val payments: PaymentReview? = null,
    val ordered: OrderedActions? = null,
) {
    init {
        require((proposal != null) xor (entry != null))
        require(proposal == null || proposal.multisig == squadron)
        require(vault == null || vault in 0..255)
        require(at == null || at in 0L..253_402_300_799_999L)
        require(detail == null || detail.entry == entry)
    }

    val key: String = proposal?.let { "p/${it.index.value}" }
        ?: requireNotNull(entry).let { "t/${it.address}/${it.signature}" }
    val context: String get() = listOfNotNull(
        proposal?.let { "#${it.index.value}" }, vault?.let { "Vault $it" }, status.title,
    ).joinToString(" · ")
    val token get() = amount?.let { if (it.role == "Net change" && it.raw.signum() > 0) "+${it.display}" else it.display }
}

internal val executionOrder = compareByDescending<ActivityLine> { it.at }
    .thenByDescending { it.proposal?.index?.value?.toBigInteger() }

internal fun ProposalView.executionLine(): ActivityLine {
    require(status == ProposalStatus.V_executed && read.match && read.endpoints.distinct().size == 2)
    require(units(index.value).signum() > 0)
    vaultIndex?.let { require(it in 0L..255L) }
    val payments = if (kind == ProposalViewKind.V_vault) paymentReview(actions) else null
    val ordered = orderedActions(payments)
    if (ordered != null && !ordered.transfersOnly) {
        return ActivityLine(
            multisig, ordered.title, ordered.category, EntryStatus.Executed, statusAt, vaultIndex?.toInt(),
            ordered.linkedDeposit, ProposalTarget(multisig, index), creator,
            keeper = SignRules.settlesByKeeper(actions), actionCount = actions.size,
            incomplete = SignRules.hasIncompleteDecode(this), payments = payments, ordered = ordered,
        )
    }
    if (payments != null && (payments.heading != null || payments.totalRaw == null)) {
        val total = payments.totalRaw?.let {
            val asset = payments.lines.first().asset
            ActivityAmount(asset.mint.value, asset.decimals.toInt(), it, "Transfer total")
        }
        return ActivityLine(
            multisig, payments.heading ?: "Transfer",
            if (payments.otherActions == 0) EntryKind.Transfer else EntryKind.Other,
            EntryStatus.Executed, statusAt, vaultIndex?.toInt(), total,
            ProposalTarget(multisig, index), creator, payments.lines.map { it.from }.distinct().singleOrNull(),
            recipient = null, keeper = SignRules.settlesByKeeper(actions), actionCount = actions.size,
            incomplete = SignRules.hasIncompleteDecode(this), payments = payments, ordered = ordered,
        )
    }
    val main = if (kind == ProposalViewKind.V_vault) SignRules.mainAction(actions.filterNot { it.kind == "account.create" }) else null
    val (category, description) = when {
        kind == ProposalViewKind.V_config || main?.kind == "config" -> EntryKind.Settings to "Settings change"
        kind == ProposalViewKind.V_batch -> EntryKind.Other to "Batch"
        main is DecodedActionTransfer -> EntryKind.Transfer to "Transfer"
        main is DecodedActionSwap -> EntryKind.Swap to "Swap"
        main is DecodedActionPerpOpen -> EntryKind.Position to "Open position"
        main is DecodedActionPerpClose -> EntryKind.Position to "Close position"
        main is DecodedActionPerpCollateral -> EntryKind.Position to "Change collateral"
        main is DecodedActionPerpAccount -> EntryKind.Position to "Position account"
        else -> EntryKind.Other to "Vault action"
    }
    val money = when (main) {
        is DecodedActionTransfer -> main.asset.amount(main.amount, "Transfer amount")
        is DecodedActionSwap -> main.sell.amount(main.sellAmount, "Swap input")
        is DecodedActionPerpOpen -> main.collateral?.let { it.asset.amount(it.amount, "Collateral") }
        is DecodedActionPerpClose -> main.collateral?.let { it.asset.amount(it.amount, "Collateral") }
        is DecodedActionPerpCollateral -> main.asset.amount(main.amount, "Collateral")
        else -> null
    }
    val send = main as? DecodedActionTransfer
    return ActivityLine(
        multisig, description, category, EntryStatus.Executed, statusAt, vaultIndex?.toInt(), money,
        ProposalTarget(multisig, index), creator, send?.from, send?.to, SignRules.settlesByKeeper(actions),
        actions.size, SignRules.hasIncompleteDecode(this),
    )
}

internal fun ActivityLine.withDetail(scope: ActivityScope, result: HistoryDetail): ActivityLine {
    require(entry == result.entry && squadron == scope.squadron && vault == scope.vault.takeIf { scope.tab == ActivityTab.Funds })
    val funds = scope.tab == ActivityTab.Funds
    val asset = result.changes.singleOrNull { it.account == result.entry.address && it.mint == scope.mint }
    val label = when {
        result.entry.failed -> "Failed transaction"
        !funds -> result.operations.firstOrNull() ?: "Squadron transaction"
        asset == null && scope.mint != "SOL" -> "Token change unavailable"
        asset == null || asset.net.raw.signum() == 0 -> "No net balance change"
        asset.net.raw.signum() < 0 -> "Vault debit"
        else -> "Vault credit"
    }
    return copy(title = label, amount = if (funds) asset?.net else null, detail = result, detailUnavailable = false)
}

internal data class DisplayLine(
    val row: ActivityLine,
    val label: String?,
    val sourceName: String?,
    val recipientName: String?,
    val creatorName: String?,
) {
    fun party(name: String?, key: Address) = listOfNotNull(name, Fmt.shortKey(key.value)).joinToString(" · ")
}

internal data class ActivityFilters(
    val search: String = "",
    val vault: Int? = null,
    val kind: EntryKind? = null,
    val status: EntryStatus? = null,
) {
    fun apply(rows: List<ActivityLine>, contacts: List<Contact>, labels: Map<String, String>): List<DisplayLine> {
        val names = contacts.associate { it.address to it.name }
        val term = search.trim()
        return rows.mapNotNull { line ->
            if ((vault != null && line.vault != vault) ||
                (kind != null && line.kind != kind && line.ordered?.kinds?.contains(kind) != true) ||
                (status != null && line.status != status)) return@mapNotNull null
            val item = DisplayLine(line, labels[line.key], names[line.source], names[line.recipient], names[line.creator])
            if (term.isEmpty()) return@mapNotNull item
            if (line.proposal != null && term.removePrefix("#").let { it.isNotEmpty() && it.all(Char::isDigit) }) {
                return@mapNotNull item.takeIf {
                    line.proposal.index.value == term.removePrefix("#") ||
                        (!term.startsWith("#") && line.ordered?.matches(term) == true)
                }
            }
            if (line.ordered?.matches(term) == true) return@mapNotNull item
            val payments = line.payments?.lines.orEmpty()
            val keys = listOfNotNull(line.source?.value, line.recipient?.value, line.creator?.value, line.entry?.address,
                line.entry?.signature, line.amount?.mint) + payments.flatMap { listOf(it.from.value, it.to.value, it.asset.mint.value) }
            val words = listOfNotNull(line.context, line.title, line.kind.title, line.kind.code,
                line.amount?.asset?.takeIf { it == "USDC" || it == "SOL" }, line.amount?.exact, line.amount?.role,
                item.label, item.sourceName, item.recipientName, item.creatorName) + payments.flatMap {
                listOfNotNull(it.amount.value, it.asset.symbol, names[it.from], names[it.to])
            }
            if (keys.any { it.contains(term) || Fmt.shortKey(it).contains(term) } ||
                words.any { it.contains(term, ignoreCase = true) }) item else null
        }
    }
}

internal fun localDateTime(
    millis: Long?, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault(),
): String = millis?.let {
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withLocale(locale)
        .withZone(zone).format(Instant.ofEpochMilli(it))
} ?: "Time unavailable"
