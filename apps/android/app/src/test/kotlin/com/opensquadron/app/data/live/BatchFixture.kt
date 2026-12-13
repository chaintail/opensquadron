package com.opensquadron.app.data.live

import com.opensquadron.app.feature.proposals.*
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.*
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.util.Base64
import kotlin.test.assertIs
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.wire.SquadsPda

/** Same SDK account bytes, seven transfers and partial progress as web batchReview.test.ts.
 * No wallet, network, live account or locally signed transaction is involved. */
internal class BatchFixture(size: Long = 7L, executed: Long = 3L, status: String = "approved") {
    data class Record(
        val bytes: ByteArray,
        val owner: String = SquadsAccounts.PROGRAM_ID,
        val executable: Boolean = false,
    ) {
        fun edited(change: (ByteBuffer) -> Unit): Record {
            val next = bytes.copyOf()
            change(ByteBuffer.wrap(next).order(ByteOrder.LITTLE_ENDIAN))
            return copy(bytes = next)
        }
    }

    data class Request(val host: String, val keys: List<String>, val floor: Long?)
    val pair = EndpointPair("https://rpc-a.test", "https://rpc-b.test")
    val index = "9007199254740993"
    val ms = account("multisig_rent_none").getValue("address").jsonPrimitive.content
    val tx = SquadsPda.transaction(ms, index).pubkey
    val proposal = SquadsPda.proposal(ms, index).pubkey
    val target = ProposalTarget(Address(ms), U64(index))
    val lookup = table.getValue("key").jsonPrimitive.content
    val tableAddresses = table.getValue("addresses").jsonArray.map { it.jsonPrimitive.content }
    val records = mutableMapOf<String, Record>()
    val calls = mutableListOf<Request>()
    val methods = mutableListOf<Pair<String, String>>()
    var slot: (Request) -> Long = { 4000L }
    var record: (Request, String, Record) -> Record? = { _, _, row -> row }
    var genesis: (String) -> String = { MAINNET }

    init {
        records[ms] = Record(bytes("multisig_rent_none"))
        // The SDK draft vector deliberately encodes -1 to exercise signed i64 decoding.
        // A supported UnixMs is needed to exercise progress on an actual draft.
        val voting = Record(bytes("proposal_$status"))
        records[proposal] = if (status == "draft") voting.edited { it.putLong(49, 1_700_000_000L) } else voting
        records[tx] = Record(bytes("batch")).edited {
            it.putInt(83, size.toInt())
            it.putInt(87, executed.toInt())
        }
        for (i in 1L..minOf(10L, size)) add(i)
    }

    fun child(ordinal: Long) = SquadsPda.batchTransaction(ms, index, ordinal).pubkey

    fun add(ordinal: Long, message: String = "transfer_no_lookup") {
        val derived = SquadsPda.batchTransaction(ms, index, ordinal)
        val source = bytes("vault_transaction_$message")
        val start = 87 + ByteBuffer.wrap(source).order(ByteOrder.LITTLE_ENDIAN).getInt(83)
        val bumps = byteArrayOf(derived.bump.toByte(), 1, 0, 0, 0, SquadsPda.ephemeral(tx, 0).bump.toByte())
        records[derived.pubkey] = Record(bytes("vault_batch_transaction").copyOf(8) + bumps +
            source.copyOfRange(start, source.size))
    }

    fun withLookup(ordinal: Long = 2L, extended: Long = 3999L) {
        add(ordinal, "one_lookup_program_loaded")
        val raw = ByteBuffer.allocate(56 + tableAddresses.size * 32).order(ByteOrder.LITTLE_ENDIAN)
        raw.putInt(0, 1)
        raw.putLong(4, -1L)
        raw.putLong(12, extended)
        raw.position(56)
        tableAddresses.forEach { raw.put(Base58.decode(it)) }
        records[lookup] = Record(raw.array(), LookupTables.PROGRAM_ID)
    }

    private val wire = RpcTransport { host, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val method = request.getValue("method").jsonPrimitive.content
        val params = request.getValue("params").jsonArray
        methods += host.toString() to method
        val result = when (method) {
            "getGenesisHash" -> JsonPrimitive(genesis(host.toString()))
            "getMultipleAccounts" -> {
                val read = Request(host.toString(), params[0].jsonArray.map { it.jsonPrimitive.content },
                    params[1].jsonObject["minContextSlot"]?.jsonPrimitive?.long)
                calls += read
                buildJsonObject {
                    put("context", buildJsonObject { put("slot", slot(read)) })
                    put("value", JsonArray(read.keys.map { key ->
                        val row = records[key]?.let { record(read, key, it) }
                        if (row == null) JsonNull else buildJsonObject {
                            val b64 = Base64.getEncoder().encodeToString(row.bytes)
                            put("data", JsonArray(listOf(JsonPrimitive(b64), JsonPrimitive("base64"))))
                            put("owner", row.owner)
                            put("lamports", 1)
                            put("executable", row.executable)
                            put("rentEpoch", 0)
                        }
                    }))
                }
            }
            else -> throw AssertionError("Unexpected RPC method $method")
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", result)
        }.toString()
    }

    val reader = VerifiedChainReader(SolanaRpc(pair.primary, pair.secondary, wire), maxVerifiedAccountsPerBatch = 10)
    val gateway = LiveSignChainGateway(pair.primary, pair.secondary, wire, clockReader = object : ChainClockReader {
        override suspend fun readVerifiedClock(minContextSlot: Long?) =
            ClockReadResult.Success(minContextSlot ?: 4000L, 1, NOW / 1000, listOf(pair.primary, pair.secondary))
    }, nowMsProvider = { NOW })

    fun load(): DetailRead = runBlocking {
        loadReview(target, pair, gateway) { _, _ -> throw AssertionError("Batch attempted simulation") }
    }

    fun review() = assertIs<DetailRead.Ready>(load()).review
    fun page(binding: BatchBinding, first: Long = 1) =
        assertIs<BatchRead.Page>(reader.loadBatchPage(binding, first))

    companion object {
        const val NOW = 1_700_000_020_000L
        const val MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"

        private fun inputs(name: String): Map<String, JsonObject> {
            val file = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")),
                "packages/vectors/out/squads/$name.json").toFile()
            return Json.parseToJsonElement(file.readText()).jsonObject.getValue("cases").jsonArray.associate {
                it.jsonObject.getValue("name").jsonPrimitive.content to it.jsonObject.getValue("input").jsonObject
            }
        }

        private val accounts by lazy { inputs("accounts") }
        private val table by lazy {
            inputs("message").getValue("one_lookup_program_loaded").getValue("lookupTables").jsonArray.single().jsonObject
        }
        private fun account(name: String) = accounts.getValue(name)
        private fun bytes(name: String) = account(name).getValue("dataHex").jsonPrimitive.content
            .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }
}
