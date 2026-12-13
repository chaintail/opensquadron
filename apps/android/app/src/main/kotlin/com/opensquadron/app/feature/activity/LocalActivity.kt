package com.opensquadron.app.feature.activity

import android.content.Context
import com.opensquadron.app.wallet.SOLANA_MAINNET
import java.io.Writer
import java.time.Instant
import java.util.UUID
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address

internal data class LabelEdit(val key: String, val expected: String?, val text: String)

private const val STALE = "This label changed. Reopen the entry before editing it."
private const val LABEL_ERROR = "Couldn’t read or save local labels."

/** A random revision survives deletion. Two editors cannot silently overwrite a changed or deleted note. */
internal class ActivityLabels(context: Context, private val squadron: Address, member: Address?) {
    val preferences = context.applicationContext.getSharedPreferences("activity-labels-v1", Context.MODE_PRIVATE)
    private val identity = member?.let { "wallet/${it.value}" } ?: "watch"
    private val prefix = "$SOLANA_MAINNET/$identity/${squadron.value}/"

    private fun valid(text: String) = text.length <= 80 && text == text.trim() &&
        text.none { it.isISOControl() || it.category == CharCategory.FORMAT || it.category == CharCategory.LINE_SEPARATOR ||
            it.category == CharCategory.PARAGRAPH_SEPARATOR }

    private fun decode(raw: String): String {
        val text = raw.drop(37)
        require(raw.length >= 37 && raw[36] == '/' && UUID.fromString(raw.take(36)).toString() == raw.take(36) && valid(text))
        return text
    }

    fun list(): Map<String, String> = synchronized(lock) {
        preferences.all.mapNotNull { (key, value) ->
            if (!key.startsWith(prefix)) return@mapNotNull null
            val text = decode(value as String)
            if (text.isBlank()) null else key.removePrefix(prefix) to text
        }.toMap()
    }

    fun edit(row: ActivityLine): LabelEdit = synchronized(lock) {
        require(row.squadron == squadron)
        val key = prefix + row.key
        val raw = preferences.getString(key, null)
        LabelEdit(key, raw, raw?.let(::decode).orEmpty())
    }

    fun save(row: ActivityLine, edit: LabelEdit, input: String, current: () -> Boolean): String? = synchronized(lock) {
        val clean = input.trim()
        try {
            when {
                row.squadron != squadron || prefix + row.key != edit.key || !current() -> STALE
                !valid(clean) -> "Use up to 80 characters without hidden formatting."
                edit.expected != preferences.getString(edit.key, null) -> STALE
                !preferences.edit().putString(edit.key, "${UUID.randomUUID()}/$clean").commit() -> LABEL_ERROR
                else -> null
            }
        } catch (_: Exception) { LABEL_ERROR }
    }

    private companion object { val lock = Any() }
}

internal enum class LedgerFormat(val extension: String) { CSV("csv"), JSON("json") }

internal class LedgerExport(
    val scope: ActivityScope,
    rows: List<DisplayLine>,
    val format: LedgerFormat,
    val coverage: String,
    val includeLabels: Boolean = false,
    private val sameReport: () -> Boolean = { true },
    private val sameNames: () -> Boolean = { true },
) {
    // Project fields by provenance. A public address or chain term can also be someone's label.
    val rows = rows.map { if (includeLabels) it else DisplayLine(it.row, null, null, null, null) }

    fun current() = sameReport() && sameNames()

    init {
        require(rows.isNotEmpty() && rows.all { it.row.squadron == scope.squadron })
    }
    val name get() = "opensquadron-${scope.tab.name.lowercase()}-${scope.squadron.value.take(4)}-" +
        "${scope.squadron.value.takeLast(4)}.${format.extension}"

    /** Newest first on the phone. Oldest first in the ledger, without re-sorting missing times. */
    fun write(out: Writer, current: () -> Boolean = { true }) {
        check(current() && this.current())
        val detailed = rows.any { it.row.ordered != null }
        val columns = rows.first().record(scope, detailed).keys
        if (format == LedgerFormat.CSV) {
            out.write(columns.joinToString(",") + "\r\n")
        } else {
            val header = buildJsonObject {
                put("multisig", scope.squadron.value)
                put("network", SOLANA_MAINNET)
                put("history", scope.tab.title)
                put("coverage", coverage)
                put("columns", JsonArray(columns.map { JsonPrimitive(it) }))
            }
            out.write(header.toString().dropLast(1) + ",\"rows\":[")
        }
        rows.asReversed().forEachIndexed { index, row ->
            check(current() && sameReport())
            val record = row.record(scope, detailed)
            if (format == LedgerFormat.CSV) {
                out.write(record.entries.joinToString(",") { (column, value) ->
                    if (column == "amount" || column == "raw_amount") value.orEmpty() else csvCell(value)
                } + "\r\n")
            } else {
                if (index > 0) out.write(",")
                out.write(JsonObject(record.mapValues { (column, value) ->
                    if (value != null && (column == "payment_lines" || column == "action_details")) Json.parseToJsonElement(value)
                    else JsonPrimitive(value)
                }).toString())
            }
        }
        check(current() && this.current())
        if (format == LedgerFormat.JSON) out.write("]}\n")
    }
}

private fun DisplayLine.record(scope: ActivityScope, detailed: Boolean): Map<String, String?> = with(row) {
    val time = at?.let { Instant.ofEpochMilli(it).toString() }
    linkedMapOf(
        "proposal" to proposal?.index?.value,
        "executed_at" to time.takeIf { proposal != null },
        "kind" to kind.code,
        "title" to title,
        "counterparty" to recipient?.let { recipientName ?: it.value },
        "label" to label,
        "vault" to vault?.let { "Vault $it" },
        "asset" to amount?.asset,
        "amount" to amount?.exact,
        "usd" to null,
        "usd_price_at" to null,
        "fill_signature" to null,
        "squadron" to squadron.value,
        "source" to source?.value,
        "source_name" to sourceName,
        "recipient" to recipient?.value,
        "recipient_name" to recipientName,
        "payment_lines" to payments?.let { review ->
            buildJsonArray {
                for (line in review.lines) add(buildJsonObject {
                    put("source", line.from.value)
                    put("destination", line.to.value)
                    put("amount", line.amount.value)
                    put("mint", line.asset.mint.value)
                    put("decimals", line.asset.decimals)
                })
            }.toString()
        },
        "creator" to creator?.value,
        "creator_name" to creatorName,
        "amount_role" to amount?.role,
        "mint" to amount?.mint,
        "raw_amount" to amount?.raw?.toString(),
        "decimals" to amount?.decimals?.toString(),
        "status" to status.title,
        "keeper_required" to keeper.toString().takeIf { proposal != null },
        "action_count" to actionCount.toString().takeIf { proposal != null },
        "incomplete_decode" to incomplete.toString().takeIf { proposal != null },
        "account" to entry?.address,
        "account_mint" to scope.mint.takeIf { scope.tab == ActivityTab.Funds },
        "transaction_signature" to entry?.signature,
        "block_time" to time.takeIf { entry != null },
        "slot" to entry?.slot?.toString(),
        "fee_lamports" to detail?.fee?.toString(),
        "details_checked" to (detail != null).toString().takeIf { entry != null },
    ).apply {
        if (detailed) put("action_details", ordered?.let { JsonArray(it.entries).toString() })
    }
}

internal fun csvCell(value: String?): String {
    if (value == null) return ""
    val visible = value.dropWhile { it.isWhitespace() || it.isISOControl() || it.category == CharCategory.FORMAT }
    val guard = value.firstOrNull() in listOf('\t', '\n', '\r') || visible.firstOrNull()?.let { it in "=+-@＝＋－＠" } == true
    val safe = if (guard) "'$value" else value
    return if (safe.any { it in "\",\r\n" }) "\"" + safe.replace("\"", "\"\"") + "\"" else safe
}
