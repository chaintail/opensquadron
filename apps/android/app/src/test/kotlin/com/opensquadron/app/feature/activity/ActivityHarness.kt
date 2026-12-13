package com.opensquadron.app.feature.activity

import com.opensquadron.app.data.live.VerifiedChainReader
import com.opensquadron.app.feature.members.GovernanceFixture
import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.send.MAINNET_GENESIS
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.tx.wire.SquadsPda

internal fun testSig(index: Int) = Base58.encode(ByteArray(64) { (index + it).toByte() })
internal fun AccountInfo.editBytes(edit: (ByteBuffer) -> Unit): AccountInfo {
    val bytes = Base64.getDecoder().decode(dataB64)
    edit(ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN))
    return copy(dataB64 = Base64.getEncoder().encodeToString(bytes))
}

internal fun signatureRow(
    seq: Int, slot: Long = 9000L - seq, time: Long? = 1_800_000_000L - seq, error: JsonElement = JsonNull,
): JsonObject = buildJsonObject {
    put("signature", testSig(seq))
    put("slot", slot)
    put("blockTime", JsonPrimitive(time))
    put("err", error)
    put("confirmationStatus", "finalized")
}

internal class ActivityHarness {
    val f = GovernanceFixture()
    val scope = ActivityScope(Address(f.id))
    val pair = f.pair
    val source = Address(f.vault)
    val recipient = Address(f.payee)
    val sol = AssetRef(AssetMint("SOL"), "Mistaken symbol", 9)
    val usd = AssetRef(AssetMint(USD_COIN), "Fake name", 6)
    val send = DecodedActionTransfer(asset = sol, from = source, to = recipient, amount = Exact("1.000000001"))
    val records get() = f.rows
    val calls = ConcurrentLinkedQueue<Pair<String, String>>()
    private val template = run { f.config(); f.post() }
    var slot = f.hash.slot
    var genesis = MAINNET_GENESIS
    var mutation: (String, AccountInfo) -> AccountInfo = { _, row -> row }
    var account: (String, String, JsonArray) -> JsonElement = { _, method, _ -> error(method) }
    val transport = RpcTransport { host, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val method = request.getValue("method").jsonPrimitive.content
        val params = request.getValue("params").jsonArray
        calls.add(method to host.toString())
        val response = when (method) {
            "getGenesisHash" -> JsonPrimitive(if (host.toString() == pair.secondary) genesis else MAINNET_GENESIS)
            "getMultipleAccounts" -> buildJsonObject {
                put("context", buildJsonObject { put("slot", slot) })
                put("value", JsonArray(params[0].jsonArray.map { key ->
                    val row = records[key.jsonPrimitive.content]?.let { mutation(host.toString(), it) }
                    if (row == null) JsonNull else buildJsonObject {
                        put("data", JsonArray(listOf(JsonPrimitive(row.dataB64), JsonPrimitive("base64"))))
                        put("owner", row.owner.value)
                        put("lamports", row.lamports.value.toLong())
                        put("executable", row.executable)
                        put("rentEpoch", 0)
                    }
                }))
            }
            else -> account(host.toString(), method, params)
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", response)
        }.toString()
    }
    val chain = VerifiedChainReader(SolanaRpc(pair.primary, pair.secondary, transport), "finalized")
    val device = DeviceActivity(pair, transport)

    fun number(highest: String) {
        records[f.id] = f.rosterRow(f.roster).editBytes { it.putLong(78, highest.toBigInteger().toLong()) }
    }

    fun pair(index: String, seconds: Long = 1_800_000_000L, executed: Boolean = true) {
        val proposal = SquadsPda.proposal(f.id, index)
        val transaction = SquadsPda.transaction(f.id, index)
        val number = index.toBigInteger().toLong()
        records[proposal.pubkey] = template.getValue(SquadsPda.proposal(f.id, "1").pubkey)
            .copy(address = Address(proposal.pubkey)).editBytes {
                it.putLong(40, number)
                it.put(48, if (executed) 5.toByte() else 1.toByte())
                it.putLong(49, seconds)
                it.put(57, proposal.bump.toByte())
            }
        records[transaction.pubkey] = template.getValue(SquadsPda.transaction(f.id, "1").pubkey)
            .copy(address = Address(transaction.pubkey)).editBytes {
                it.putLong(72, number)
                it.put(80, transaction.bump.toByte())
            }
    }

    fun view(
        index: String = "1", at: Long = 1_800_000_000_000L, action: DecodedAction = send, vault: Long = 0,
    ) = ProposalView(
        scope.squadron, U64(index), ProposalViewKind.V_vault, ProposalStatus.V_executed, false, at,
        threshold = 2, rejectCutoff = 1, approved = listOf(f.actor, Address(f.other)),
        rejected = emptyList(), cancelled = emptyList(), creator = f.actor, vaultIndex = vault,
        actions = listOf(action), flags = emptyList(),
        read = VerifiedRead(emptyList(), listOf(pair.primary, pair.secondary), true),
        pdas = ProposalViewPdas(Address(SquadsPda.transaction(f.id, index).pubkey),
            Address(SquadsPda.proposal(f.id, index).pubkey)),
    )

    fun tx(
        address: String = f.id, seq: Int = 1, error: JsonElement = JsonNull, fee: Long = 5000,
        slot: Long = 9000L - seq, before: String = "18446744073709551615", after: String = "9007199254740993",
        mint: String = USD_COIN,
    ): JsonObject {
        val operation = MessageDigest.getInstance("SHA-256").digest("global:proposal_approve".toByteArray()).copyOf(8)
        fun token(amount: String) = buildJsonObject {
            put("accountIndex", 1)
            put("mint", mint)
            put("uiTokenAmount", buildJsonObject {
                put("amount", amount)
                put("decimals", 6)
            })
        }
        return buildJsonObject {
            put("slot", slot)
            put("version", 0)
            put("blockTime", 1_800_000_000L - seq)
            put("transaction", buildJsonObject {
                put("signatures", JsonArray(listOf(JsonPrimitive(testSig(seq)))))
                put("message", buildJsonObject {
                    put("header", buildJsonObject { put("numRequiredSignatures", 1) })
                    put("recentBlockhash", f.other)
                    put("accountKeys", JsonArray(listOf(f.actor.value, address, SquadsPda.PROGRAM_ID).map { JsonPrimitive(it) }))
                    put("instructions", JsonArray(listOf(buildJsonObject {
                        put("programIdIndex", 2)
                        put("accounts", JsonArray(listOf(JsonPrimitive(1))))
                        put("data", Base58.encode(operation))
                    })))
                })
            })
            put("meta", buildJsonObject {
                put("fee", fee)
                put("err", error)
                put("preBalances", Json.parseToJsonElement("[15000,18446744073709551615,0]"))
                put("postBalances", Json.parseToJsonElement("[10000,9007199254740993,0]"))
                put("preTokenBalances", JsonArray(listOf(token(before))))
                put("postTokenBalances", JsonArray(listOf(token(after))))
            })
        }
    }
}

internal fun JsonObject.with(name: String, value: JsonElement): JsonObject = JsonObject(this + (name to value))
