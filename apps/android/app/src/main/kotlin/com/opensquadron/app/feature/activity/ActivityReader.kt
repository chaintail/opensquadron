package com.opensquadron.app.feature.activity

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.data.live.ExecutionCursor
import com.opensquadron.app.data.live.ExecutionPage
import com.opensquadron.app.data.live.VerifiedChainReader
import com.opensquadron.app.feature.members.mintPrecision
import com.opensquadron.app.feature.members.verifiedRoster
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.settings.EndpointPair
import java.net.URI
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.wire.SquadsPda

internal class HistoryMismatch : Exception()
internal class HistoryUnavailable : Exception()

internal data class ActivityAddress(val key: String, val decimals: Int?, val slot: Long)

internal data class ActivityWindow(
    val scope: ActivityScope,
    val rows: List<ActivityLine> = emptyList(),
    val highest: U64? = null,
    val scanned: Int = 0,
    val absent: Int = 0,
    val incomplete: List<U64> = emptyList(),
    val otherStatuses: Int = 0,
    val nextExecution: ExecutionCursor? = null,
    val address: ActivityAddress? = null,
    val partial: Boolean = false,
    val before: String? = null,
) {
    val more get() = nextExecution != null || before != null

    fun append(page: ExecutionPage): ActivityWindow {
        require(scope.tab == ActivityTab.Proposals && scope.squadron == page.multisig)
        require(page.read.match && page.read.endpoints.distinct().size == 2)
        require(highest == null || (nextExecution != null && highest == page.highest))
        val high = units(page.highest.value)
        val start = high - scanned.toBigInteger()
        val following = start - page.scanned.toBigInteger()
        require(page.scanned in 0..49 && following.signum() >= 0 && (page.scanned > 0 || high.signum() == 0))
        require(page.scanned == page.entries.size + page.incomplete.size + page.absent + page.otherStatuses)
        require((page.next?.next?.value ?: "0") == following.toString())
        val indices = page.incomplete + page.entries.map { it.index }
        require(indices.distinct().size == indices.size && indices.all { units(it.value) in (following + java.math.BigInteger.ONE)..start })
        val added = page.entries.map {
            require(it.multisig == scope.squadron && it.read.endpoints == page.read.endpoints)
            it.executionLine()
        }
        return copy(
            rows = (rows + added).sortedWith(executionOrder), highest = page.highest,
            scanned = Math.addExact(scanned, page.scanned), absent = Math.addExact(absent, page.absent),
            incomplete = incomplete + page.incomplete, otherStatuses = Math.addExact(otherStatuses, page.otherStatuses),
            nextExecution = page.next,
        )
    }

    fun append(target: ActivityAddress, page: HistoryPage): ActivityWindow {
        require(scope.tab != ActivityTab.Proposals)
        require(address == null || (before != null && address.copy(slot = target.slot) == target && target.slot >= address.slot))
        require(page.next == null || (page.next == page.entries.lastOrNull()?.signature && page.next != before))
        val known = rows.mapTo(mutableSetOf()) { requireNotNull(it.entry).signature }
        var ceiling = rows.lastOrNull()?.entry?.slot ?: Long.MAX_VALUE
        val added = page.entries.map {
            require(it.address == target.key && known.add(it.signature) && it.slot <= ceiling)
            ceiling = it.slot
            ActivityLine(
                scope.squadron, if (it.failed) "Failed transaction" else "Transaction", EntryKind.Transaction,
                if (it.failed) EntryStatus.Failed else EntryStatus.Finalized, it.at,
                scope.vault.takeIf { scope.tab == ActivityTab.Funds }, null, entry = it,
            )
        }
        return copy(rows = rows + added, address = target, before = page.next, partial = partial || page.partial)
    }

    fun update(line: ActivityLine): ActivityWindow {
        require(line.squadron == scope.squadron && line.entry?.address == address?.key)
        return copy(rows = rows.map { if (it.key == line.key && it.entry == line.entry) line else it })
    }
}

internal interface ActivitySource {
    suspend fun load(previous: ActivityWindow): ActivityWindow
    suspend fun detail(window: ActivityWindow, entry: HistoryEntry): HistoryDetail
}

internal class DeviceActivity(
    private val pair: EndpointPair,
    private val transport: RpcTransport = HttpRpcTransport(maxResponseBytes = 4 * 1024 * 1024),
) : ActivitySource {
    private val ids = AtomicLong()
    private val rpc by lazy { DualTransferRpc(pair, transport) }
    private val chain by lazy { VerifiedChainReader(SolanaRpc(pair.primary, pair.secondary, transport), "finalized") }

    private suspend fun target(scope: ActivityScope, previous: ActivityAddress?): ActivityAddress {
        val id = scope.squadron.value
        rpc.mainnet()
        val mint = scope.mint.takeUnless { it == "SOL" }
        val batch = rpc.verified(listOfNotNull(id, mint), previous?.slot ?: 0)
        val target = runInterruptible(Dispatchers.Default) {
            verifiedRoster(batch[id], id)
            when {
                scope.tab == ActivityTab.Squadron -> ActivityAddress(id, null, batch.slot)
                else -> {
                    val vault = SquadsPda.vault(id, scope.vault).pubkey
                    if (mint == null) ActivityAddress(vault, 9, batch.slot) else {
                        val asset = mintPrecision(mint, batch[mint])
                        val key = TransferAsset.Token(mint, asset.decimals, asset.program, false).associatedAddress(vault)
                        ActivityAddress(key, asset.decimals, batch.slot)
                    }
                }
            }
        }
        if (previous != null && previous.copy(slot = batch.slot) != target) throw HistoryMismatch()
        return target
    }

    private suspend fun history(method: String, argument: String, options: JsonObject): Pair<JsonElement, JsonElement> =
        coroutineScope {
            fun read(url: String) = async(Dispatchers.IO) {
                runInterruptible {
                    val id = JsonPrimitive(ids.incrementAndGet())
                    val body = buildJsonObject {
                        put("jsonrpc", "2.0")
                        put("id", id)
                        put("method", method)
                        put("params", JsonArray(listOf(JsonPrimitive(argument), options)))
                    }
                    val reply = Json.parseToJsonElement(transport.post(URI(url), body.toString())).jsonObject
                    require(reply["jsonrpc"] == JsonPrimitive("2.0") && reply["id"] == id)
                    if ("error" in reply) throw HistoryUnavailable()
                    reply.getValue("result")
                }
            }
            val first = read(pair.primary)
            val second = read(pair.secondary)
            first.await() to second.await()
        }

    override suspend fun load(previous: ActivityWindow): ActivityWindow = withContext(Dispatchers.IO) {
        require(pair.problem() == null)
        val scope = previous.scope
        if (scope.tab == ActivityTab.Proposals) {
            val result = runInterruptible { chain.loadExecutions(scope.squadron, previous.nextExecution) }
            when (result) {
                is RepositoryResult.Success -> previous.append(result.value)
                is RepositoryResult.EndpointMismatch -> throw HistoryMismatch()
                else -> throw HistoryUnavailable()
            }
        } else {
            val account = target(scope, previous.address)
            val (left, right) = history("getSignaturesForAddress", account.key, buildJsonObject {
                put("limit", HISTORY_PAGE)
                put("commitment", "finalized")
                previous.before?.let { put("before", it) }
            })
            previous.append(account, parseHistory(account.key, previous.before, left, right))
        }
    }

    override suspend fun detail(window: ActivityWindow, entry: HistoryEntry): HistoryDetail = withContext(Dispatchers.IO) {
        require(window.scope.tab != ActivityTab.Proposals && window.rows.any { it.entry == entry })
        val account = requireNotNull(window.address)
        require(account.key == entry.address)
        rpc.mainnet()
        val (left, right) = history("getTransaction", entry.signature, buildJsonObject {
            put("encoding", "json")
            put("maxSupportedTransactionVersion", 1)
            put("commitment", "finalized")
        })
        val result = verifiedDetail(entry, left, right)
        if (window.scope.tab == ActivityTab.Funds && result.changes.any {
                it.account == account.key && it.mint == window.scope.mint && it.decimals != account.decimals
            }) throw HistoryMismatch()
        result
    }
}
