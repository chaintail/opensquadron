package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.sign.*
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertIs
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.RpcTransport

/** The published SDK vectors use the same proposal and transaction PDA. The combined case
 * concatenates just their Borsh action bodies, preserving order. No account data leaves here. */
internal class ConfigRecordFixture(
    status: String = "executed",
    actions: List<String> = listOf(GRANT),
    private val hasLimit: Boolean = false,
    stale: Boolean = false,
) {
    companion object {
        const val NOW = 1_700_000_020_000L
        const val GRANT = "config_AddSpendingLimit_4"
        const val REMOVE = "config_RemoveSpendingLimit_5"
        const val ADD = "config_AddMember_0"
        const val DROP = "config_RemoveMember_1"
        const val THRESHOLD = "config_ChangeThreshold_2"
        const val LOCK = "config_SetTimeLock_3"
        const val COLLECT = "config_SetRentCollector_6"
        const val CLEAR = "config_SetRentCollector_7"
        private val sdk by lazy {
            val file = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")),
                "packages/vectors/out/squads/accounts.json").toFile()
            Json.parseToJsonElement(file.readText()).jsonObject.getValue("cases").jsonArray.associate {
                it.jsonObject.getValue("name").jsonPrimitive.content to it.jsonObject.getValue("input").jsonObject
            }
        }
        private fun field(name: String, key: String) = sdk.getValue(name).getValue(key).jsonPrimitive.content
        private fun raw(name: String) = field(name, "dataHex").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }

    val endpoints = EndpointPair("https://rpc-a.test", "https://rpc-b.test")
    val multisig = field("multisig_rent_none", "address")
    val tx = field(GRANT, "address")
    val proposal = field("proposal_active", "address")
    val limit = field("spending_limit_3", "address")
    val target = ProposalTarget(Address(multisig), U64("9007199254740993"))
    val calls = ConcurrentLinkedQueue<Pair<String, String>>()
    var disagree = false
    var mintAccount: Pair<String, ByteArray>? = null

    val roster = raw("multisig_rent_none").apply {
        if (stale) copyInto(this, 86, 78, 86) // staleTransactionIndex = transactionIndex
    }
    var transaction = raw(actions.first()).copyOfRange(0, 81) +
        ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(actions.size).array() +
        actions.fold(byteArrayOf()) { all, name ->
            val wire = raw(name)
            require(field(name, "address") == tx && wire[81] == 1.toByte())
            all + wire.copyOfRange(85, wire.size)
        }
    private val proposalBytes = when (status) {
        // Retain the two actual approval entries when modeling the completed transaction.
        "executed" -> raw("proposal_approved").also { raw("proposal_executed").copyInto(it, 48, 48, 57) }
        "draft" -> raw("proposal_draft").also {
            ByteBuffer.wrap(it).order(ByteOrder.LITTLE_ENDIAN).putLong(49, NOW / 1_000)
        }
        else -> raw("proposal_$status")
    }
    private val currentLimit = raw("spending_limit_3")

    private fun row(bytes: ByteArray, owner: String = SquadsAccounts.PROGRAM_ID) = buildJsonObject {
        put("owner", owner)
        put("lamports", 1)
        put("executable", false)
        put("rentEpoch", 0)
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(bytes)), JsonPrimitive("base64"))))
    }

    private val wire = RpcTransport { host, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val method = request.getValue("method").jsonPrimitive.content
        val params = request.getValue("params").jsonArray
        calls += host.toString() to method
        val result = when (method) {
            "getGenesisHash" -> JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
            "getMultipleAccounts", "getProgramAccounts" -> buildJsonObject {
                put("context", buildJsonObject { put("slot", 4000) })
                put("value", if (method == "getProgramAccounts") buildJsonArray {
                    if (hasLimit) add(buildJsonObject {
                        put("pubkey", limit)
                        put("account", row(currentLimit))
                    })
                } else JsonArray(params[0].jsonArray.map {
                    when (it.jsonPrimitive.content) {
                        multisig -> row(roster)
                        proposal -> row(proposalBytes)
                        tx -> if (disagree && host.toString() == endpoints.secondary) row(raw(LOCK)) else row(transaction)
                        limit -> if (hasLimit) row(currentLimit) else JsonNull
                        mintAccount?.first -> row(requireNotNull(mintAccount).second, Programs.TOKEN)
                        else -> JsonNull
                    }
                }))
            }
            else -> throw AssertionError("Unexpected method $method")
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", result)
        }.toString()
    }
    val gateway = LiveSignChainGateway(endpoints.primary, endpoints.secondary, wire, clockReader = object : ChainClockReader {
        override suspend fun readVerifiedClock(minContextSlot: Long?) =
            ClockReadResult.Success(minContextSlot ?: 4000L, 1, NOW / 1_000, listOf(endpoints.primary, endpoints.secondary))
    }, nowMsProvider = { NOW })

    fun read(): DetailRead = runBlocking {
        loadReview(target, endpoints, gateway) { _, _ -> throw AssertionError("Unexpected vault simulation") }
    }

    fun review() = assertIs<DetailRead.Ready>(read()).review
}
