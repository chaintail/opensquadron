package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertIs
import kotlinx.serialization.json.*
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.tx.create.TransferAsset

/** Public SDK roster and synthetic account bytes, no wallet or network. */
internal class HoldingsFixture(
    val mint: String = USDC,
    val program: String = Programs.TOKEN,
    val decimals: Int = 6,
    val vaultIndex: Int = 0,
    native: Long = 2_000_000_000L,
    val creator: Address = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"),
) {
    data class Row(val owner: String, val bytes: ByteArray, val lamports: Long = 1, val executable: Boolean = false)
    data class Read(val host: String, val keys: List<String>, val floor: Long?)
    val pair = EndpointPair("https://rpc-a.test/private-a", "https://rpc-b.test/private-b")
    val multisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    val recipient = Address("Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A")
    val scope = SendScope(multisig, vaultIndex, creator, pair)
    val vault = scope.vault.value
    val token get() = TransferAsset.Token(mint, decimals, program, false)
    val ata get() = token.associatedAddress(vault)
    val other = Base58.encode(ByteArray(32) { 9 })
    val rows = mutableMapOf<String, Row>()
    val hints = mutableMapOf<String, MutableList<String>>()
    val requests = ConcurrentLinkedQueue<Read>()
    val calls = ConcurrentLinkedQueue<Pair<String, String>>()
    var genesis: (String) -> String = { GENESIS }
    var response: (Read, String, Row?) -> Row? = { _, _, row -> row }
    var slot: (Read) -> Long = { 12_000L }

    init {
        rows[multisig.value] = Row(SquadsAccounts.PROGRAM_ID, roster)
        rows[creator.value] = Row(Programs.SYSTEM, byteArrayOf(), 1_000_000_000L)
        rows[vault] = Row(Programs.SYSTEM, byteArrayOf(), native)
        rows[mint] = Row(program, ByteArray(82).apply { this[44] = decimals.toByte(); this[45] = 1 })
    }

    fun add(
        address: String, raw: Long, frozen: Boolean = false, visible: Boolean = true, suffix: ByteArray = byteArrayOf(),
        owner: String = vault, mintKey: String = mint, programKey: String = program,
    ) {
        val data = ByteArray(165)
        Base58.address(mintKey).copyInto(data)
        Base58.address(owner).copyInto(data, 32)
        ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN).putLong(64, raw)
        data[108] = if (frozen) 2 else 1
        rows[address] = Row(programKey, data + suffix)
        if (visible) hints.getOrPut(programKey) { mutableListOf() }.add(address)
    }

    val transport = RpcTransport { host, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val method = request.getValue("method").jsonPrimitive.content
        val params = request.getValue("params").jsonArray
        calls += host.toString() to method
        val result = when (method) {
            "getGenesisHash" -> JsonPrimitive(genesis(host.toString()))
            "getTokenAccountsByOwner" -> buildJsonObject {
                require(host.toString() == pair.primary)
                val candidateProgram = params[1].jsonObject.getValue("programId").jsonPrimitive.content
                val candidates = if (params[0].jsonPrimitive.content == vault) hints[candidateProgram].orEmpty() else emptyList()
                put("context", buildJsonObject { put("slot", 12_000L) })
                put("value", JsonArray(candidates.map { buildJsonObject { put("pubkey", it) } }))
            }
            "getMultipleAccounts" -> {
                val read = Read(host.toString(), params[0].jsonArray.map { it.jsonPrimitive.content },
                    params[1].jsonObject["minContextSlot"]?.jsonPrimitive?.long)
                requests += read
                buildJsonObject {
                    put("context", buildJsonObject { put("slot", slot(read)) })
                    put("value", JsonArray(read.keys.map { key ->
                        val row = response(read, key, rows[key])
                        if (row == null) JsonNull else buildJsonObject {
                            val encoded = Base64.getEncoder().encodeToString(row.bytes)
                            put("data", JsonArray(listOf(JsonPrimitive(encoded), JsonPrimitive("base64"))))
                            put("owner", row.owner)
                            put("lamports", row.lamports)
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
    val rpc = DualTransferRpc(pair, transport)
    suspend fun identity() = assertIs<IdentityRead.Verified>(readSquadronIdentity(multisig, pair, transport)).identity
    suspend fun read() = VaultReader(pair, transport).read(multisig, listOf(vaultIndex), 11_000)
    suspend fun vaults() = assertIs<BalanceRead.Verified>(read())
    suspend fun readAssets() = VaultReader(pair, transport).readAssets(multisig, listOf(vaultIndex), 11_000)
    suspend fun assets() = assertIs<BalanceRead.Verified>(readAssets())
    suspend fun balances() = loadSendBalances(scope, transport)
    suspend fun send(found: BalanceRead.Verified): SendBalances {
        rpc.mainnet()
        return spendableAccounts(scope, found, rpc)
    }

    companion object {
        const val GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
        private val roster by lazy {
            val file = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")),
                "packages/vectors/out/squads/accounts.json").toFile()
            Json.parseToJsonElement(file.readText()).jsonObject.getValue("cases").jsonArray.single {
                it.jsonObject.getValue("name").jsonPrimitive.content == "multisig_rent_none"
            }.jsonObject.getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content
                .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        }
    }
}
