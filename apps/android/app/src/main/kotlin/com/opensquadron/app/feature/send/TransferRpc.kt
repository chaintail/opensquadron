package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.STOP
import java.math.BigInteger
import java.net.URI
import java.util.Base64
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.rpc.AgreedHeightsDecision
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.MAX_SLOT_GAP
import opensquadron.chaincore.rpc.NON_ATOMIC_SLOT_JITTER
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.wire.UnsignedTransaction

// Full genesis hash from solana-sdk ClusterType::MainnetBeta. The wallet's shortened chain ID is insufficient here.
internal const val MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
private const val MAX_SAFE = 9_007_199_254_740_991L
private const val VALIDITY = 150L
private const val MIN_FRESH_BLOCKS = 118L
private const val MIN_RELEASE_BLOCKS = 12L

internal data class Accounts(val slot: Long, val entries: Map<String, AccountInfo?>) {
    operator fun get(key: String): AccountInfo? = entries.getValue(key)
    fun sameState(other: Accounts): Boolean = entries.keys == other.entries.keys && entries.all { (key, row) ->
        row?.copy(slot = 0) == other[key]?.copy(slot = 0)
    }
}

internal data class RecentHash(val hash: String, val expires: Long, val slot: Long)
internal data class Simulated(val fee: BigInteger, val accounts: Accounts)

internal interface TransferRpc {
    val pair: EndpointPair
    suspend fun mainnet()
    suspend fun verified(addresses: List<String>, minSlot: Long): Accounts
    suspend fun freshHash(minSlot: Long): RecentHash
    suspend fun checkHash(hash: RecentHash, minSlot: Long)
    suspend fun expired(height: Long): Boolean
    suspend fun simulate(tx: UnsignedTransaction, addresses: List<String>, minSlot: Long): Pair<Simulated, Simulated>
}

/** Unsigned simulation only. No submit operation is exposed through this transport. */
internal class DualTransferRpc(
    override val pair: EndpointPair,
    private val transport: RpcTransport = HttpRpcTransport(),
) : TransferRpc {
    init { require(pair.problem() == null) }
    private val read = SolanaRpc(pair.primary, pair.secondary, transport)
    private val requestId = AtomicLong()
    private val endpoints = listOf(pair.primary, pair.secondary)

    private suspend fun <T> both(block: (String) -> T): Pair<T, T> = coroutineScope {
        val a = async { runInterruptible(Dispatchers.IO) { block(pair.primary) } }
        val b = async { runInterruptible(Dispatchers.IO) { block(pair.secondary) } }
        a.await() to b.await()
    }

    private fun request(host: String, method: String, parameters: List<JsonElement>): JsonElement {
        val id = JsonPrimitive(requestId.incrementAndGet())
        val body = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", JsonArray(parameters))
        }
        val result = Json.parseToJsonElement(transport.post(URI(host), body.toString())).jsonObject
        ensureTransfer(result["jsonrpc"] == JsonPrimitive("2.0") && result["id"] == id && "error" !in result, UNAVAILABLE)
        return result["result"] ?: throw SendStop(UNAVAILABLE)
    }

    private fun contextual(host: String, method: String, value: String, minSlot: Long): Pair<Long, JsonElement> {
        val options = buildJsonObject {
            put("commitment", "confirmed")
            put("minContextSlot", minSlot)
        }
        val response = request(host, method, listOf(JsonPrimitive(value), options)).jsonObject
        val slot = response.getValue("context").jsonObject.getValue("slot").jsonPrimitive.long
        ensureTransfer(slot in minSlot..MAX_SAFE, CHANGED)
        return slot to response.getValue("value")
    }

    override suspend fun mainnet() {
        val genesis = both { request(it, "getGenesisHash", emptyList()) }
        ensureTransfer(genesis.first == genesis.second, STOP)
        ensureTransfer(genesis.first == JsonPrimitive(MAINNET_GENESIS), "Both providers must use Solana mainnet.")
    }

    override suspend fun verified(addresses: List<String>, minSlot: Long): Accounts = runInterruptible(Dispatchers.IO) {
        require(addresses.distinct().size == addresses.size)
        val raw = read.readVerified(addresses, minContextSlot = minSlot)
        val answer = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        val receipt = answer.read
        ensureTransfer(receipt.match && receipt.endpoints == endpoints && receipt.accounts.size == addresses.size &&
            answer.accounts.size == addresses.size, STOP)
        val slot = receipt.accounts.first().slot
        ensureTransfer(slot in minSlot..MAX_SAFE, CHANGED)
        val entries = addresses.mapIndexed { i, address ->
            val proof = receipt.accounts[i]
            ensureTransfer(proof.slot == slot && proof.address.value == address, STOP)
            val account = answer.accounts[i]
            ensureTransfer(account == null || (account.slot == slot && account.address.value == address), STOP)
            address to account
        }
        Accounts(slot, entries.toMap())
    }

    private suspend fun agreedHeights() = runInterruptible(Dispatchers.IO) {
        val decision = read.readVerifiedHeights()
        ensureTransfer(decision is AgreedHeightsDecision.Agreed, UNAVAILABLE)
        decision as AgreedHeightsDecision.Agreed
    }

    override suspend fun freshHash(minSlot: Long): RecentHash {
        val heights = agreedHeights()
        val (a, b) = both { host ->
            val current = if (host == pair.primary) heights.first else heights.second
            val json = SolanaRpc(host, transport = transport).getLatestBlockhash(minContextSlot = maxOf(current.slot, minSlot))
            val slot = json.getValue("slot").jsonPrimitive.long
            val end = json.getValue("lastValidBlockHeight").jsonPrimitive.long
            val advance = slot - current.slot
            val left = end - current.blockHeight
            ensureTransfer(advance in 0..MAX_SLOT_GAP &&
                left in (VALIDITY - NON_ATOMIC_SLOT_JITTER)..(VALIDITY + advance + NON_ATOMIC_SLOT_JITTER), STOP)
            RecentHash(json.getValue("blockhash").jsonPrimitive.content, end, slot)
        }
        val (earlier, later) = if (a.slot <= b.slot) a to b else b to a
        val gap = later.slot - earlier.slot
        ensureTransfer(gap <= MAX_SLOT_GAP && (later.expires - earlier.expires) in
            (-NON_ATOMIC_SLOT_JITTER)..(gap + NON_ATOMIC_SLOT_JITTER), STOP)
        ensureTransfer(a.hash != b.hash || a.expires == b.expires, STOP)
        ensureTransfer(earlier.expires - heights.maxHeight >= MIN_FRESH_BLOCKS, EXPIRED)
        checkValidity(earlier, minSlot)
        return earlier
    }

    private suspend fun checkValidity(hash: RecentHash, minSlot: Long) {
        val (a, b) = both { contextual(it, "isBlockhashValid", hash.hash, maxOf(hash.slot, minSlot)) }
        ensureTransfer(abs(a.first - b.first) <= MAX_SLOT_GAP && a.second == b.second, STOP)
        ensureTransfer(a.second == JsonPrimitive(true), EXPIRED)
    }

    override suspend fun expired(height: Long): Boolean = agreedHeights().minHeight > height

    override suspend fun checkHash(hash: RecentHash, minSlot: Long) {
        val heights = agreedHeights()
        ensureTransfer(hash.expires - heights.maxHeight in MIN_RELEASE_BLOCKS..(VALIDITY + NON_ATOMIC_SLOT_JITTER), EXPIRED)
        checkValidity(hash, minSlot)
    }

    override suspend fun simulate(
        tx: UnsignedTransaction,
        addresses: List<String>,
        minSlot: Long,
    ): Pair<Simulated, Simulated> {
        require(addresses.distinct().size == addresses.size)
        val message = Base64.getEncoder().encodeToString(tx.message)
        val wire = Base64.getEncoder().encodeToString(tx.wire)
        val result = both { host ->
            val (feeSlot, value) = contextual(host, "getFeeForMessage", message, minSlot)
            ensureTransfer(value != JsonNull, EXPIRED)
            val fee = value.jsonPrimitive
            ensureTransfer(!fee.isString && fee.content.matches(Regex("[1-9][0-9]{0,19}")), SIMULATION_STOP)
            val amount = BigInteger(fee.content)
            ensureTransfer(amount.bitLength() <= 64, SIMULATION_STOP)
            val reply = SolanaRpc(host, transport = transport).simulate(
                wire, sigVerify = false, replaceRecentBlockhash = false, accounts = addresses,
            )
            val slot = reply.getValue("slot").jsonPrimitive.long
            ensureTransfer(slot >= minSlot && abs(slot - feeSlot) <= MAX_SLOT_GAP, CHANGED)
            ensureTransfer(reply["err"] == JsonNull, SIMULATION_STOP)
            val rows = reply["accounts"]?.jsonArray ?: throw SendStop(SIMULATION_STOP)
            ensureTransfer(rows.size == addresses.size, SIMULATION_STOP)
            val entries = addresses.mapIndexed { i, address ->
                val row = rows[i].takeIf { it != JsonNull }?.let { ContractJson.decode<AccountInfo>("AccountInfo", it.toString()) }
                ensureTransfer(row == null || (row.slot == slot && row.address.value == address), SIMULATION_STOP)
                address to row
            }
            Simulated(amount, Accounts(slot, entries.toMap()))
        }
        ensureTransfer(abs(result.first.accounts.slot - result.second.accounts.slot) <= MAX_SLOT_GAP &&
            result.first.fee == result.second.fee, STOP)
        return result
    }
}
