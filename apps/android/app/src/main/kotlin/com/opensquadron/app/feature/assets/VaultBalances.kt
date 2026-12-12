package com.opensquadron.app.feature.assets

import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import java.net.URI
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.ReadVerifiedResult
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.wire.SquadsPda

/** The receive address is always derived here, never taken from a response or link. */
internal fun vaultAddress(multisig: Address, index: Int) = Address(SquadsPda.vault(multisig.value, index).pubkey)

internal data class Holding(
    val vault: Int,
    val mint: String,
    val raw: String,
    val decimals: Int,
    val frozen: Boolean = false,
    val token2022: Boolean = false,
) {
    val exact get() = Fmt.rawToExact(raw, decimals)
    val name get() = when (mint) {
        "SOL" -> "SOL"
        PercolatorDecoder.USDC_MINT -> "USDC"
        else -> Fmt.shortKey(mint)
    }
}

internal sealed interface BalanceRead {
    data class Verified(
        val items: List<Holding>,
        val earliestSlot: Long,
        val incompleteVaults: Set<Int>,
    ) : BalanceRead
    data object Mismatch : BalanceRead
    data object Unavailable : BalanceRead
}

internal data class TokenAccount(val mint: String, val raw: BigInteger, val frozen: Boolean)

/** SPL base layout, including the Token-2022 account-type byte. Amounts never pass through a float. */
internal fun decodeToken(info: AccountInfo, program: String, owner: Address): TokenAccount {
    require(!info.executable && info.owner.value == program && program in listOf(Programs.TOKEN, Programs.TOKEN_2022))
    val data = Base64.getDecoder().decode(info.dataB64)
    require(data.size == 165 || (program == Programs.TOKEN_2022 && data.size > 165 && data[165].toInt() == 2))
    require(data[108].toInt() in 1..2)
    require(Base58.encode(data.copyOfRange(32, 64)) == owner.value)
    return TokenAccount(
        Base58.encode(data.copyOfRange(0, 32)),
        BigInteger(1, data.copyOfRange(64, 72).reversedArray()),
        data[108].toInt() == 2,
    )
}

internal fun decodeDecimals(info: AccountInfo, program: String): Int {
    require(!info.executable && info.owner.value == program && program in listOf(Programs.TOKEN, Programs.TOKEN_2022))
    val data = Base64.getDecoder().decode(info.dataB64)
    require(data.size == 82 || (program == Programs.TOKEN_2022 && data.size > 165 && data[165].toInt() == 1))
    require(data[45].toInt() == 1)
    return data[44].toInt() and 255
}

/**
 * A single index supplies *addresses only*. Its answer can omit accounts. Every displayed amount,
 * token owner, mint and decimal count must come from the independent byte comparison in [verified].
 * This read model is never evidence for signing.
 */
internal class VaultReader(
    private val pair: EndpointPair,
    private val transport: RpcTransport = HttpRpcTransport(),
) {
    private val rpc = SolanaRpc(pair.primary, pair.secondary, transport)

    private fun verified(
        keys: List<String>,
        minSlot: Long,
        observed: (Long) -> Unit = {},
    ): List<AccountInfo?> = keys.chunked(100).flatMap { chunk ->
        val raw = rpc.readVerified(chunk, minContextSlot = minSlot)
        val answer = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", raw.toString())
        require(answer.read.match && answer.read.endpoints == listOf(pair.primary, pair.secondary))
        require(answer.accounts.size == chunk.size && answer.read.accounts.size == chunk.size)
        for ((i, key) in chunk.withIndex()) {
            val receipt = answer.read.accounts[i]
            require(receipt.address.value == key && receipt.slot >= minSlot)
            observed(receipt.slot)
            answer.accounts[i]?.let { require(it.address.value == key && it.slot == receipt.slot) }
        }
        answer.accounts
    }

    private fun candidates(owner: Address, program: String, minSlot: Long): Pair<Long, List<String>> {
        val id = JsonPrimitive(1)
        val request = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", "getTokenAccountsByOwner")
            put("params", JsonArray(listOf(
                JsonPrimitive(owner.value),
                buildJsonObject { put("programId", program) },
                buildJsonObject {
                    put("commitment", "confirmed")
                    put("encoding", "base64")
                    put("minContextSlot", minSlot)
                    put("dataSlice", buildJsonObject { put("offset", 0); put("length", 0) })
                },
            )))
        }
        val envelope = Json.parseToJsonElement(transport.post(URI(pair.primary), request.toString())).jsonObject
        require(envelope["jsonrpc"] == JsonPrimitive("2.0") && envelope["id"] == id && "error" !in envelope)
        val result = envelope.getValue("result").jsonObject
        val slot = result.getValue("context").jsonObject.getValue("slot").jsonPrimitive.long
        require(slot >= minSlot)
        val rows = result.getValue("value").jsonArray
        require(rows.size <= 500)
        val keys = rows.map { row ->
            val key = row.jsonObject.getValue("pubkey").jsonPrimitive.content
            Base58.address(key)
            key
        }
        require(keys.distinct().size == keys.size)
        return slot to keys
    }

    private fun tokens(index: Int, owner: Address, program: String, minSlot: Long): List<Holding> {
        val (slot, addresses) = candidates(owner, program, minSlot)
        val accounts = verified(addresses, slot).map { requireNotNull(it) }
        val grouped = accounts.map { decodeToken(it, program, owner) }.groupBy { it.mint }
        val mints = verified(grouped.keys.toList(), accounts.maxOfOrNull { it.slot } ?: slot)
        return grouped.entries.mapIndexedNotNull { i, (mint, rows) ->
            val amount = rows.fold(BigInteger.ZERO) { sum, account -> sum.add(account.raw) }
            require(amount.bitLength() <= 64)
            if (amount.signum() == 0) return@mapIndexedNotNull null
            val decimals = decodeDecimals(requireNotNull(mints[i]), program)
            Holding(index, mint, amount.toString(), decimals, rows.any { it.frozen }, program == Programs.TOKEN_2022)
        }
    }

    suspend fun read(
        multisig: Address,
        indexes: List<Int>,
        minSlot: Long,
        onNative: (BalanceRead.Verified) -> Unit = {},
    ): BalanceRead = try {
        require(indexes.isNotEmpty() && indexes.distinct() == indexes && indexes.all { it in 0..255 })
        val vaults = indexes.associateWith { vaultAddress(multisig, it) }
        var earliest = Long.MAX_VALUE
        val native = runInterruptible(Dispatchers.IO) {
            verified(vaults.values.map { it.value }, minSlot) { earliest = minOf(earliest, it) }
        }
        val sol = indexes.mapIndexed { i, index ->
            val account = native[i]
            if (account != null) require(account.owner.value == Programs.SYSTEM && !account.executable)
            Holding(index, "SOL", account?.lamports?.value ?: "0", 9)
        }
        onNative(BalanceRead.Verified(sol, earliest, indexes.toSet()))
        val network = Semaphore(2)
        val found = coroutineScope {
            vaults.flatMap { (index, owner) ->
                listOf(Programs.TOKEN, Programs.TOKEN_2022).map { program ->
                    async {
                        network.withPermit {
                            try {
                                index to runInterruptible(Dispatchers.IO) { tokens(index, owner, program, earliest) }
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (stop: VerificationMismatchException) {
                                throw stop
                            } catch (_: Exception) {
                                index to null
                            }
                        }
                    }
                }
            }.awaitAll()
        }
        BalanceRead.Verified(
            items = sol + found.flatMap { it.second.orEmpty() },
            earliestSlot = earliest,
            incompleteVaults = found.filter { it.second == null }.map { it.first }.toSet(),
        )
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: VerificationMismatchException) {
        BalanceRead.Mismatch
    } catch (_: Exception) {
        BalanceRead.Unavailable
    }
}
