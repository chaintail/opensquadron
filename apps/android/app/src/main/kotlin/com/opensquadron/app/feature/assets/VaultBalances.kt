package com.opensquadron.app.feature.assets

import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.swap.WRAPPED_SOL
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
    val canonicalUnit get() = when (mint) {
        PercolatorDecoder.USDC_MINT, TETHER_MINT -> decimals == 6 && !token2022
        "SOL", WRAPPED_SOL -> decimals == 9 && !token2022
        else -> true
    }
    val name get() = when (mint) {
        "SOL" -> "SOL"
        WRAPPED_SOL -> if (canonicalUnit) "wSOL" else Fmt.shortKey(mint)
        PercolatorDecoder.USDC_MINT -> if (canonicalUnit) "USDC" else Fmt.shortKey(mint)
        TETHER_MINT -> if (canonicalUnit) "USDT" else Fmt.shortKey(mint)
        else -> Fmt.shortKey(mint)
    }
}

internal sealed interface BalanceRead {
    data class Verified(
        val items: List<Holding>,
        val earliestSlot: Long,
        val incompleteVaults: Set<Int>,
        val sources: Map<Holding, TokenSources> = emptyMap(),
        val checkedMainnetSquadron: Address? = null,
        val restrictedNative: Set<Int> = emptySet(),
    ) : BalanceRead
    data object Mismatch : BalanceRead
    data object Unavailable : BalanceRead
}

internal data class TokenAccount(
    val mint: String, val raw: BigInteger, val frozen: Boolean, val address: Address, val simple: Boolean,
)

/** SPL base layout, including the Token-2022 account-type byte. Amounts never pass through a float. */
internal fun decodeToken(info: AccountInfo, program: String, owner: Address): TokenAccount {
    require(!info.executable && info.owner.value == program && program in listOf(Programs.TOKEN, Programs.TOKEN_2022))
    val data = Base64.getDecoder().decode(info.dataB64)
    require(data.size == 165 || (program == Programs.TOKEN_2022 && data.size > 165 && data[165].toInt() == 2))
    require(data[108].toInt() in 1..2)
    require(Base58.encode(data.copyOfRange(32, 64)) == owner.value)
    val mint = Base58.encode(data.copyOfRange(0, 32))
    val validNativeFlag = data[109].toInt() == 0 || mint == WRAPPED_SOL
    return TokenAccount(
        mint, BigInteger(1, data.copyOfRange(64, 72).reversedArray()),
        data[108].toInt() == 2, info.address, validNativeFlag && simpleTokenLayout(data, program),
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

    private enum class Purpose { Portfolio, Assets, Send }

    private data class TokenPage(val rows: List<Pair<Holding, TokenSources>>, val incomplete: Boolean)

    private fun tokens(index: Int, owner: Address, program: String, minSlot: Long, detailed: Boolean): TokenPage {
        val (slot, addresses) = candidates(owner, program, minSlot)
        val accounts = verified(addresses, slot)
        var incomplete = false
        val grouped = accounts.mapNotNull {
            try {
                decodeToken(requireNotNull(it), program, owner)
            } catch (failure: IllegalArgumentException) {
                if (!detailed) throw failure
                incomplete = true
                null
            }
        }.groupBy { it.mint }
        val derived = grouped.keys.associateWith { associatedKey(it, program, owner) }
        val missing = if (detailed) derived.values.mapNotNull { it?.value }.filter { it !in addresses } else emptyList()
        val keys = (grouped.keys + missing).toList()
        val verified = keys.zip(verified(keys, accounts.mapNotNull { it?.slot }.maxOrNull() ?: slot)).toMap()
        val items = grouped.mapNotNull { (mint, rows) ->
            try {
                val mintInfo = requireNotNull(verified[mint])
                val decimals = decodeDecimals(mintInfo, program)
                val ata = derived[mint]
                // Manual Send verifies unchanged account lamports. Native token transfers
                // change those lamports, so keep wrapped SOL in the portfolio only.
                val supported = mint != WRAPPED_SOL && simpleTransferMint(mintInfo, decimals)
                val amounts = TokenSources(owner, program, mint, decimals, supported, rows, ata, mintInfo.slot)
                val checked = when {
                    !detailed || ata == null || amounts.source != null -> amounts
                    ata.value in addresses -> amounts.copy(invalid = true)
                    else -> amounts.withAssociated(verified[ata.value])
                }
                if (checked.invalid) incomplete = true
                if (checked.total.signum() == 0) null else checked.aggregate(index) to checked
            } catch (failure: IllegalArgumentException) {
                if (!detailed) throw failure
                incomplete = true
                null
            }
        }
        return TokenPage(items, incomplete)
    }

    suspend fun read(
        multisig: Address,
        indexes: List<Int>,
        minSlot: Long,
        onNative: (BalanceRead.Verified) -> Unit = {},
    ): BalanceRead = readVaults(multisig, indexes, minSlot, Purpose.Portfolio, onNative)

    /** Assets can offer a route into Send. Verify the cluster and directly check any associated
     * account omitted by discovery, alongside the existing mint request. */
    suspend fun readAssets(
        multisig: Address,
        indexes: List<Int>,
        minSlot: Long,
        onNative: (BalanceRead.Verified) -> Unit = {},
    ): BalanceRead = readVaults(multisig, indexes, minSlot, Purpose.Assets, onNative)

    /** Send already checked both genesis hashes before verifying the member. Share Assets’
     * detailed discovery so an unrelated closed token account cannot hide a healthy ATA. */
    suspend fun readForSend(multisig: Address, index: Int, minSlot: Long): BalanceRead =
        readVaults(multisig, listOf(index), minSlot, Purpose.Send) {}

    private suspend fun readVaults(
        multisig: Address, indexes: List<Int>, minSlot: Long, purpose: Purpose,
        onNative: (BalanceRead.Verified) -> Unit,
    ): BalanceRead = try {
        require(indexes.isNotEmpty() && indexes.distinct() == indexes && indexes.all { it in 0..255 })
        val vaults = indexes.associateWith { vaultAddress(multisig, it) }
        var earliest = Long.MAX_VALUE
        val native = runInterruptible(Dispatchers.IO) {
            if (purpose == Purpose.Assets) rpc.verifyMainnet()
            verified(vaults.values.map { it.value }, minSlot) { earliest = minOf(earliest, it) }
        }
        val restricted = mutableSetOf<Int>()
        val sol = indexes.mapIndexed { i, index ->
            val account = native[i]
            if (account != null) {
                require(account.owner.value == Programs.SYSTEM && !account.executable)
                if (account.dataB64.isNotEmpty()) restricted += index
            }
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
                                index to runInterruptible(Dispatchers.IO) {
                                    tokens(index, owner, program, earliest, purpose != Purpose.Portfolio)
                                }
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
        val sources = found.flatMap { it.second?.rows.orEmpty() }.toMap()
        BalanceRead.Verified(
            items = sol + sources.keys,
            earliestSlot = earliest,
            incompleteVaults = found.filter { it.second?.incomplete != false }.map { it.first }.toSet(),
            sources = sources,
            checkedMainnetSquadron = if (purpose == Purpose.Assets) multisig else null,
            restrictedNative = restricted,
        )
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: VerificationMismatchException) {
        BalanceRead.Mismatch
    } catch (_: Exception) {
        BalanceRead.Unavailable
    }
}
