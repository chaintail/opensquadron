package com.opensquadron.app.feature.activity

import java.math.BigInteger
import java.security.MessageDigest
import kotlinx.serialization.json.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.wire.SquadsPda

internal const val HISTORY_PAGE = 20

internal data class HistoryEntry(
    val address: String, val signature: String, val slot: Long, val at: Long?, val error: JsonElement?,
) { val failed get() = error != null }

internal data class HistoryChange(
    val account: String, val mint: String, val decimals: Int, val before: BigInteger, val after: BigInteger,
) {
    val net = ActivityAmount(mint, decimals, after - before, "Net change")
}

internal data class HistoryDetail(
    val entry: HistoryEntry,
    val fee: BigInteger,
    val keys: List<String>,
    val operations: List<String>,
    val changes: List<HistoryChange>,
    val tokenBalances: Boolean,
    val version: HistoryVersion = HistoryVersion.Legacy,
    val config: V1Config? = null,
)

internal enum class HistoryVersion(val label: String) {
    Legacy("Legacy"), V0("v0"), V1("v1");

    companion object {
        fun fromResult(result: JsonObject): HistoryVersion = when (result["version"]) {
            JsonPrimitive("legacy") -> Legacy
            JsonPrimitive(0) -> V0
            JsonPrimitive(1) -> V1
            else -> throw IllegalArgumentException("Missing or unsupported transaction version")
        }
    }
}

internal data class HistoryPage(val entries: List<HistoryEntry>, val partial: Boolean, val next: String?)

private fun JsonElement.text(): String = jsonPrimitive.also { require(it.isString) }.content
private fun JsonElement.integer() = units(jsonPrimitive.also { require(!it.isString) }.content)
private fun JsonElement.small(max: Int): Int = integer().also { require(it <= max.toBigInteger()) }.toInt()
private fun JsonElement.key() = text().also { Base58.address(it) }
private fun JsonElement.signature() = text().also { Base58.signature(it) }

private fun JsonObject.timestamp(): Long? = get("blockTime")?.takeUnless { it == JsonNull }?.integer()
    ?.also { require(it <= 253_402_300_799L.toBigInteger()) }?.toLong()?.times(1000L)
private fun JsonObject.slot() = getValue("slot").integer().also {
    require(it.signum() > 0 && it.bitLength() <= 53)
}.toLong()

private fun JsonObject.errorValue(): JsonElement? = when (val error = getValue("err")) {
    JsonNull -> null
    is JsonObject -> error.also { require(it.isNotEmpty()) }
    is JsonPrimitive -> error.also { require(it.isString && it.content.isNotBlank()) }
    else -> throw IllegalArgumentException("Malformed transaction status")
}

/** An RPC signature listing is evidence of finalization, not proof of a transfer or a wallet signature. */
internal fun parseHistory(
    address: String, before: String?, primary: JsonElement, secondary: JsonElement,
): HistoryPage {
    Base58.address(address)
    before?.let { Base58.signature(it) }
    fun parse(payload: JsonElement): List<HistoryEntry> {
        val list = payload.jsonArray
        require(list.size <= HISTORY_PAGE)
        val seen = hashSetOf<String>()
        var ceiling = Long.MAX_VALUE
        return list.map {
            val row = it.jsonObject
            require(row["confirmationStatus"] == JsonPrimitive("finalized"))
            val signature = row.getValue("signature").signature()
            val slot = row.slot()
            require(signature != before && seen.add(signature) && slot <= ceiling)
            ceiling = slot
            HistoryEntry(address, signature, slot, row.timestamp(), row.errorValue())
        }
    }
    val left = parse(primary)
    val right = parse(secondary)
    val agreed = left.filter { it in right }
    if (agreed.isEmpty() && (left.isNotEmpty() || right.isNotEmpty())) throw HistoryMismatch()
    val more = maxOf(left.size, right.size) == HISTORY_PAGE
    return HistoryPage(agreed, left != right, if (more) agreed.lastOrNull()?.signature else null)
}

private data class TokenBalance(val mint: String, val decimals: Int, val amount: BigInteger)

private fun tokenBalances(node: JsonElement?, size: Int): Map<Int, TokenBalance>? {
    if (node == null || node == JsonNull) return null
    val balances = mutableMapOf<Int, TokenBalance>()
    require(node.jsonArray.size <= size)
    for (item in node.jsonArray) {
        val row = item.jsonObject
        val account = row.getValue("accountIndex").small(size - 1)
        val mint = row.getValue("mint").key()
        val raw = row.getValue("uiTokenAmount").jsonObject
        val token = TokenBalance(mint, raw.getValue("decimals").small(255), units(raw.getValue("amount").text()))
        require(balances.put(account, token) == null)
    }
    return balances
}

private val operationWords = mapOf(
    "multisig_create_v2" to "Create squadron", "multisig_add_member" to "Add member",
    "multisig_remove_member" to "Remove member", "multisig_change_threshold" to "Change approvals",
    "multisig_set_time_lock" to "Change time lock", "multisig_set_config_authority" to "Change authority",
    "multisig_set_rent_collector" to "Change rent collector", "multisig_add_spending_limit" to "Add spending limit",
    "multisig_remove_spending_limit" to "Remove spending limit", "config_transaction_create" to "Propose settings",
    "config_transaction_execute" to "Execute settings", "vault_transaction_create" to "Propose vault action",
    "vault_transaction_create_from_buffer" to "Propose buffered action", "vault_transaction_execute" to "Execute vault action",
    "proposal_create" to "Create proposal", "proposal_activate" to "Activate proposal", "proposal_approve" to "Approve",
    "proposal_reject" to "Reject", "proposal_cancel" to "Cancel", "proposal_cancel_v2" to "Cancel",
    "spending_limit_use" to "Spend under a limit", "batch_create" to "Propose batch",
    "batch_add_transaction" to "Add to batch", "batch_execute_transaction" to "Execute batch action",
    "config_transaction_accounts_close" to "Close settings accounts",
    "vault_transaction_accounts_close" to "Close vault transaction accounts",
).mapKeys { (key, _) -> MessageDigest.getInstance("SHA-256").digest("global:$key".toByteArray()).take(8) }

private fun JsonObject.operations(keys: List<String>, address: String): List<String> {
    val instructions = getValue("instructions").jsonArray
    require(instructions.size <= 256)
    return instructions.mapNotNull {
        val instruction = it.jsonObject
        val program = instruction.getValue("programIdIndex").small(keys.lastIndex)
        val accounts = instruction.getValue("accounts").jsonArray
        require(accounts.size <= 1232)
        val involved = accounts.map { index -> keys[index.small(keys.lastIndex)] }
        val data = instruction.getValue("data").text()
        require(data.length <= 1684)
        if (keys[program] != SquadsPda.PROGRAM_ID || address !in involved) null
        else operationWords[Base58.decode(data).take(8)]
    }
}

private fun JsonObject.resolveKeys(meta: JsonObject, required: Int): List<String> {
    val base = getValue("accountKeys").jsonArray
    require(base.size in required..256)
    val keys = base.map { it.key() }.toMutableList()
    val tables = get("addressTableLookups")?.takeUnless { it == JsonNull }?.jsonArray.orEmpty()
    require(tables.size <= 256)
    val loaded = meta["loadedAddresses"]?.takeUnless { it == JsonNull }?.jsonObject
    for (name in listOf("writable", "readonly")) {
        val indices = tables.sumOf {
            val table = it.jsonObject
            table.getValue("accountKey").key()
            val list = table.getValue("${name}Indexes").jsonArray
            require(list.size <= 256)
            list.forEach { index -> index.small(255) }
            list.size
        }
        val extra = loaded?.getValue(name)?.jsonArray.orEmpty()
        require(extra.size == indices && keys.size + indices <= 256)
        keys += extra.map { it.key() }
    }
    require(keys.size == keys.distinct().size)
    return keys
}

private fun parseDetail(
    item: HistoryEntry, result: JsonObject, version: HistoryVersion, v1: FinalizedV1?,
): HistoryDetail {
    require(result.slot() == item.slot && result.timestamp() == item.at)
    val transaction = result.getValue("transaction").jsonObject
    val message = transaction.getValue("message").jsonObject
    require("transactionConfig" !in transaction && "transactionConfig" !in result)
    if (version != HistoryVersion.V1) require("transactionConfig" !in message)
    if (version != HistoryVersion.V0) {
        require(message["addressTableLookups"]?.takeUnless { it == JsonNull }?.jsonArray.isNullOrEmpty())
    }
    val signatures = transaction.getValue("signatures").jsonArray
    require(signatures.size in 1..19 && signatures.map { it.signature() }.first() == item.signature)
    require(message.getValue("header").jsonObject.getValue("numRequiredSignatures").small(19) == signatures.size)
    message.getValue("recentBlockhash").key()
    val meta = result.getValue("meta").jsonObject
    require(meta.errorValue() == item.error)
    val keys = message.resolveKeys(meta, signatures.size)
    require(item.address in keys)
    if (v1 != null) require(keys == v1.keys && v1.signatures.first() == item.signature)
    val pre = meta.getValue("preBalances").jsonArray
    val post = meta.getValue("postBalances").jsonArray
    require(pre.size == keys.size && post.size == keys.size)
    val changes = keys.mapIndexed { i, key ->
        HistoryChange(key, "SOL", 9, pre[i].integer(), post[i].integer())
    }.toMutableList()
    val before = tokenBalances(meta["preTokenBalances"], keys.size)
    val after = tokenBalances(meta["postTokenBalances"], keys.size)
    if (before != null && after != null) {
        for (index in (before.keys + after.keys).sorted()) {
            val a = before[index]
            val b = after[index]
            val value = a ?: requireNotNull(b)
            require(b == null || (value.mint == b.mint && value.decimals == b.decimals))
            // One-sided records are exact only if the account did not exist on the missing side.
            if ((a == null && changes[index].before.signum() != 0) ||
                (b == null && changes[index].after.signum() != 0)) continue
            changes += HistoryChange(keys[index], value.mint, value.decimals, a?.amount ?: BigInteger.ZERO,
                b?.amount ?: BigInteger.ZERO)
        }
    }
    val operations = if (v1 == null) message.operations(keys, item.address) else v1.steps.mapNotNull { step ->
        if (keys[step.program] != SquadsPda.PROGRAM_ID || keys.indexOf(item.address) !in step.accounts) null
        else operationWords[step.data.take(8)]
    }
    return HistoryDetail(item, meta.getValue("fee").integer(), keys, operations, changes,
        before != null && after != null, version, v1?.config)
}

internal fun verifiedDetail(item: HistoryEntry, primary: JsonElement, secondary: JsonElement): HistoryDetail {
    if (primary == JsonNull || secondary == JsonNull) throw HistoryUnavailable()
    val left = primary.jsonObject
    val right = secondary.jsonObject
    if (left["version"] != right["version"] || left["transaction"] != right["transaction"]) throw HistoryMismatch()
    val version = HistoryVersion.fromResult(left)
    val v1 = if (version == HistoryVersion.V1) FinalizedV1.fromJson(left.getValue("transaction").jsonObject) else null
    val detail = parseDetail(item, left, version, v1)
    if (detail != parseDetail(item, right, version, v1)) throw HistoryMismatch()
    return detail
}
