package opensquadron.chaincore.decode.core

import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.*

data class Description(val key: String, val title: String, val lines: List<String>)

/** Same table and substitution rules as packages/decode/src/words/describe.ts.
 * The packaged JSON is a byte-identical copy of the shared table, checked by the JVM suite.
 */
class WordingRenderer(private val table: WordingTable = bundledTable) {
    private val entries: Map<String, WordingEntry> = ContractJson.encodeToElement(table).jsonObject.mapValues {
        ContractJson.codec.decodeFromJsonElement(WordingEntry.serializer(), it.value)
    }

    fun render(key: String, fields: Map<String, String?>): Description {
        val entry = requireNotNull(entries[key]) { "Unknown wording key $key" }
        fun fill(template: String): String? {
            var missing = false
            val text = field.replace(template) { match ->
                fields[match.groupValues[1]] ?: "".also { missing = true }
            }
            return if (missing) null else text
        }
        return Description(key, requireNotNull(fill(entry.title)) { "Missing title field for $key" }, entry.lines.mapNotNull(::fill))
    }

    fun describe(action: DecodedAction): Description = render(action.kind, fieldsOf(action))

    fun describePush(type: PushType, index: String? = null, market: String? = null): Description = render(
        "push." + ContractJson.encodeToElement(type).jsonPrimitive.content, mapOf("index" to index, "market" to market))

    private fun fieldsOf(action: DecodedAction): Map<String, String?> = when (action) {
        is DecodedActionTransfer -> mapOf("amount" to action.amount.value, "symbol" to symbol(action.asset),
            "from" to action.from.value, "to" to action.to.value, "toShort" to short(action.to.value))
        is DecodedActionSwap -> mapOf("sellAmount" to action.sellAmount.value, "sellSymbol" to symbol(action.sell),
            "buySymbol" to symbol(action.buy), "minBuyAmount" to action.minBuyAmount.value, "route" to action.route)
        is DecodedActionPerpOpen -> perpFields(action.venue, action.market, action.side, action.sizeUsd, action.sizeBase,
            action.limitPrice, action.settle, action.account) + ("collateral" to action.collateral?.let { "${it.amount.value} ${symbol(it.asset)}" })
        is DecodedActionPerpClose -> perpFields(action.venue, action.market, action.side, action.sizeUsd, action.sizeBase,
            action.limitPrice, action.settle, action.account)
        is DecodedActionPerpCollateral -> {
            val deposit = action.direction == DecodedActionPerpCollateralDirection.V_deposit
            val amount = "${action.amount.value} ${symbol(action.asset)}"
            mapOf("move" to if (deposit) "Add $amount to" else "Take $amount out of", "venue" to venue(action.venue),
                "amount" to action.amount.value, "symbol" to symbol(action.asset), "account" to action.account.value,
                "moveNote" to if (deposit) "The money leaves the vault and backs your positions." else "The money returns to the vault.")
        }
        is DecodedActionPerpAccount -> {
            val create = action.op == DecodedActionPerpAccountOp.V_create
            mapOf("opTitle" to if (create) "Open" else "Close", "venue" to venue(action.venue), "account" to action.account.value,
                "opNote" to if (create) "A trading account the vault needs before it can trade." else "Make sure the account holds no money first.")
        }
        is DecodedActionConfig -> mapOf("opTitle" to when (action.op) {
            ConfigOp.V_addMember -> "Add a member"
            ConfigOp.V_removeMember -> "Remove a member"
            ConfigOp.V_changeThreshold -> "Change how many approvals are needed"
            ConfigOp.V_setTimeLock -> "Change the wait before a proposal can run"
            ConfigOp.V_setRentCollector -> "Change who receives returned rent"
            ConfigOp.V_addSpendingLimit -> "Add a spending limit"
            ConfigOp.V_removeSpendingLimit -> "Remove a spending limit"
        }, "before" to action.before, "after" to action.after)
        is DecodedActionTokenAuthority -> {
            val (title, note, role) = when (action.op) {
                DecodedActionTokenAuthorityOp.V_approve -> Triple("Let another account spend tokens", "That account can move these tokens without a vote.", "Spender")
                DecodedActionTokenAuthorityOp.V_setAuthority -> Triple("Give control of a token account away", "The new controller can move everything in it.", "New controller")
                DecodedActionTokenAuthorityOp.V_closeAccount -> Triple("Close a token account", "The account is closed and its balance is sent on.", "Balance goes to")
            }
            mapOf("opTitle" to title, "opNote" to note, "account" to action.account.value,
                "toRole" to if (action.to == null) null else role, "to" to action.to?.value)
        }
        is DecodedActionSystemTakeover -> {
            val assign = action.op == DecodedActionSystemTakeoverOp.V_assign
            mapOf("opTitle" to if (assign) "Hand an account to another program" else "Change how much data an account holds",
                "opNote" to if (assign) "After this the other program controls the account." else "The account is resized by the system program.",
                "account" to action.account.value, "to" to action.to?.value)
        }
        is DecodedActionAccountCreate -> mapOf("detail" to action.detail)
        is DecodedActionTokenAccountCreate -> mapOf("detail" to action.detail)
        is DecodedActionComputeBudget -> mapOf("detail" to action.detail)
        is DecodedActionMemo -> mapOf("detail" to action.detail)
        is DecodedActionUnknown -> mapOf("programId" to action.programId.value, "accountCount" to action.accounts.size.toString(),
            "dataHex" to if (action.dataHex.length > 64) action.dataHex.take(64) + "..." else action.dataHex)
    }

    private fun perpFields(venue: VenueId, market: String, side: Side, sizeUsd: Exact?, sizeBase: Exact?,
                           price: Exact, settle: SettleMode, account: Address): Map<String, String?> = mapOf(
        "venue" to venue(venue), "market" to market, "side" to if (side == Side.V_long) "long" else "short",
        "size" to (sizeUsd?.let { "${it.value} USD" } ?: sizeBase?.let { "${it.value} ${market.substringBefore('-')}" }),
        "limitPrice" to price.value, "settleNote" to if (settle == SettleMode.V_keeper)
            "Fills a moment after you run it, not in the same step." else "Fills in the same step.", "account" to account.value)

    companion object {
        private val field = Regex("\\{([A-Za-z][A-Za-z0-9]*)\\}")
        private fun short(address: String): String = if (address.length > 12) address.take(4) + "..." + address.takeLast(4) else address
        private fun symbol(asset: AssetRef): String = asset.symbol ?: if (asset.mint.value == "SOL") "SOL" else short(asset.mint.value)
        private fun venue(venue: VenueId): String = when (venue) {
            VenueId.V_jupiter -> "Jupiter"; VenueId.V_percolator -> "Percolator"; VenueId.V_phoenix -> "Phoenix"
        }
        val bundledTable: WordingTable by lazy {
            val stream = requireNotNull(WordingRenderer::class.java.getResourceAsStream("/opensquadron/decode/wording.json")) { "Missing wording resource" }
            stream.bufferedReader(Charsets.UTF_8).use { ContractJson.codec.decodeFromString(WordingTable.serializer(), it.readText()) }
        }
    }
}
