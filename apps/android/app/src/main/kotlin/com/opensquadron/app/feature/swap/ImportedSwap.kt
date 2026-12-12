package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import java.security.MessageDigest
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.MessageCodec
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.TransactionInstruction

private const val COMPUTE = "ComputeBudget111111111111111111111111111111"
internal const val DIFFERENT_BUILD =
    "The current Jupiter route or price differs from the website’s request. You can review a new swap separately."
internal const val SITE_BUDGET =
    "The site included transaction-level compute or priority fees. Vault proposals can’t preserve those settings."

private fun digest(value: ByteArray): String = Base58.encode(MessageDigest.getInstance("SHA-256").digest(value))
private fun ByteArray.number(at: Int, count: Int) = BigInteger(1, copyOfRange(at, at + count).reversedArray())

/**
 * Built only from a fully parsed unsigned website packet. No provider instruction, site blockhash or
 * site-provided lookup data enters the proposal. A separate build tests the entire reconstructed
 * route against the market, but never supplies replacement keys, amounts or minimums.
 */
internal class ImportedSwap private constructor(
    private val original: SwapQuote,
    private val compiled: ByteArray,
    private val tables: List<AddressLookupTable>,
    private val minSlot: Long,
    val requestId: String,
    val intentId: String,
    val separateOnly: Boolean,
) {
    val messageDigest = TransferProposal.sha256Hex(compiled)
    val order get() = original.order
    val path get() = original.path
    val out get() = original.outRaw
    val minimum get() = original.minimum
    val fields get() = SwapFields(order.sell.mint, order.buy.mint, Fmt.rawToExact(order.amount, order.sell.decimals),
        order.slippage, order.venue)
    val websiteKeys get() = original.instructions().flatMap { ix ->
        listOf(AccountMeta(ix.programId)) + ix.accounts
    }.groupBy { it.pubkey }.map { (key, uses) ->
        AccountMeta(key, uses.any { it.isSigner }, uses.any { it.isWritable })
    }

    suspend fun preview(workflow: SwapWorkflow): SwapReview {
        ensureTransfer(!separateOnly, SITE_BUDGET)
        val live = workflow.quote(order)
        // Reject a site's artificially poor floor as well as a now-unattainable floor.
        ensureTransfer(original.sameRoute(live) && BigInteger(live.outRaw) >= BigInteger(minimum) &&
            BigInteger(out) >= BigInteger(live.minimum), DIFFERENT_BUILD)
        val candidate = original.copy(slot = live.slot, impact = live.impact, requestedAt = live.requestedAt)
        val review = workflow.preview(candidate, minSlot)
        ensureTransfer(matches(review), CHANGED)
        return review
    }

    fun matches(review: SwapReview): Boolean {
        if (separateOnly || review.quote.outRaw != out || review.quote.minimum != minimum ||
            !original.sameRoute(review.quote) || !compiled.contentEquals(review.state.proposal.compactMessage())) return false
        return tables.all { review.state.pinned.swapTable(it.key).addresses == it.addresses }
    }

    companion object {
        /** Called by BrowserPacket only after static keys and any paired-RPC lookup indexes resolve. */
        fun reconstruct(
            raw: ByteArray,
            instructions: List<TransactionInstruction>,
            tables: List<AddressLookupTable>,
            scope: SwapScope,
            balances: SwapBalances,
        ): ImportedSwap {
            ensureTransfer(balances.canPropose && scope.member != null, SWAP_PERMISSION)
            require(raw.size in 1..1232 && instructions.size in 1..8 && tables.size <= 4)
            val budgets = instructions.takeWhile { it.programId == COMPUTE }
            require(budgets.size <= 2 && budgets.all { it.accounts.isEmpty() && it.data.isNotEmpty() } &&
                budgets.distinctBy { it.data.first() }.size == budgets.size)
            for (ix in budgets) {
                val data = ix.data
                when (data.first().toInt()) {
                    2 -> require(data.size == 5 && data.number(1, 4).toLong() in 1..1_400_000L)
                    3 -> require(data.size == 9)
                    else -> error("Unsupported compute request")
                }
            }
            val body = instructions.drop(budgets.size)
            val route = body.single { it.programId == JupiterSwap.PROGRAM }
            val start = body.indexOf(route)
            val close = body.size == start + 2
            require(start in 0..4 && (close || start == body.lastIndex))
            val data = route.data
            val shared = data.first() == 0xd1.toByte()
            val at = if (shared) 9 else 8
            // Two u64 amounts, u16 slippage, two u16 fee fields, then the u32 step count.
            val countAt = at + 8 + 8 + 2 + 2 + 2
            val steps = data.number(countAt, 4).toLong()
            require(steps in 1..2L && data.size == countAt + 4 + steps.toInt() * 5)
            val venues = List(steps.toInt()) { index ->
                val variant = data[countAt + 4 + 5 * index].toInt() and 255
                SwapVenue.entries.single { it.variant == variant }
            }
            require((!shared && venues.size == 1) || (shared && venues ==
                listOf(SwapVenue.BYREAL, SwapVenue.RAYDIUM)))
            val amount = data.number(at, 8).toString()
            val out = data.number(at + 8, 8)
            val slip = data.number(at + 16, 2).toInt()
            require(slip in tolerances)
            val minimum = JupiterSwap.minimumOutRaw(out, slip)
            require(minimum.signum() > 0)
            val keys = route.accounts
            fun mint(index: Int): String {
                val key = keys[index].pubkey
                return if (key == WRAPPED_SOL && close) "SOL" else key
            }
            val mints = if (shared) 6 else 3
            val sell = balances.assets.single { it.mint == mint(mints) }
            val buy = buyChoices(balances.assets, scope.vaultIndex).single { it.mint == mint(mints + 1) }
            val order = SwapOrder(scope, sell, buy, amount, slip, venues.singleOrNull())
            val fixed = if (shared) 12 else 10
            val legs = if (shared) {
                val middle = keys[fixed + 13].pubkey
                require(middle != sell.spl && middle != buy.spl)
                listOf(RouteLeg(venues[0], keys[fixed + 3].pubkey, sell.spl, middle),
                    RouteLeg(venues[1], keys[fixed + 21 + 3].pubkey, middle, buy.spl))
            } else {
                val venue = venues.single()
                val pool = fixed + (if (venue == SwapVenue.ONE) 2 else 3)
                listOf(RouteLeg(venue, keys[pool].pubkey, sell.spl, buy.spl))
            }
            require(legs.distinctBy { it.pool }.size == legs.size)
            // Wire account privileges are global. Restore the router's per-use vault roles, then
            // compile both lists to compare every effective privilege, key, byte and instruction.
            val directActor = fixed + if (venues.first() == SwapVenue.ONE) 6 else 1
            val local = keys.mapIndexed { i, key ->
                when {
                    i == (if (shared) 1 else 0) -> AccountMeta(key.pubkey, isSigner = true)
                    !shared && i == directActor -> AccountMeta(key.pubkey, isWritable = venues.first() == SwapVenue.ONE)
                    else -> key
                }
            }
            val quote = SwapQuote(order, out.toString(), minimum.toString(), legs, null,
                TransactionInstruction(route.programId, local, data).model(),
                order.setupInstructions(start).map { it.model() }, order.closeInstruction()?.model(),
                tables.map { it.key }, null, 0)
            val expected = quote.instructions()
            fun compact(list: List<TransactionInstruction>, lookups: List<AddressLookupTable> = emptyList()) =
                MessageCodec.compact(MessageCodec.compile(scope.vault, list, lookups))
            val normalized = compact(expected)
            require(normalized.contentEquals(compact(body)))
            val frozen = tables.map { AddressLookupTable(it.key, it.addresses) }
            val compiled = compact(expected, frozen)
            require(compiled.contentEquals(compact(body, frozen)))
            return ImportedSwap(quote, compiled, frozen, balances.slot, digest(raw), digest(normalized), budgets.isNotEmpty())
        }
    }
}
