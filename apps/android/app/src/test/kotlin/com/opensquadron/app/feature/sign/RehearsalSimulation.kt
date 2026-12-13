package com.opensquadron.app.feature.sign

import com.opensquadron.app.feature.proposals.simulateVault
import com.opensquadron.app.feature.settings.EndpointPair
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.SolanaRpc

/** The frozen transfer is one lamport beyond the largest exactly representable odd JS integer. */
internal class RehearsalSimulation {
    val pair = EndpointPair("https://rpc.alpha.example/rpc", "https://rpc.beta.test/rpc")
    private val amount = 9_007_199_254_740_993L
    private val rent = 1_000_000L
    val simulations = AtomicInteger()
    var shortBy = 0L

    private fun sol(lamports: Long) = buildJsonObject {
        put("owner", "11111111111111111111111111111111")
        put("executable", false)
        put("data", buildJsonArray { add(""); add("base64") })
        put("lamports", lamports)
        put("rentEpoch", 0)
    }

    /** Use the real decompiled instructions, account comparator, v0 probe and exact diff check.
     * This dispatcher is the entire network. No script is permitted to submit a probe. */
    fun check(snapshot: VerifiedProposalSnapshot, instructions: List<Ix>, owner: Address): SimulationCheck {
        val transfer = snapshot.proposal.actions.single() as DecodedActionTransfer
        val keys = listOf(transfer.from.value, transfer.to.value)
        val transport = RpcTransport { uri, body ->
            check(uri.toString() in listOf(pair.primary, pair.secondary))
            val call = Json.parseToJsonElement(body).jsonObject
            val params = call.getValue("params").jsonArray
            val result = when (call.getValue("method").jsonPrimitive.content) {
                "getMultipleAccounts" -> {
                    check(params[0].jsonArray.map { it.jsonPrimitive.content } == keys)
                    JsonArray(listOf(sol(rent + amount), sol(rent)))
                }
                "getLatestBlockhash" -> buildJsonObject {
                    put("blockhash", transfer.to.value)
                    put("lastValidBlockHeight", 400_000_000L)
                }
                "simulateTransaction" -> {
                    val options = params[1].jsonObject
                    check(options.getValue("sigVerify").jsonPrimitive.boolean == false)
                    check(options.getValue("replaceRecentBlockhash").jsonPrimitive.boolean)
                    check(options.getValue("accounts").jsonObject.getValue("addresses")
                        .jsonArray.map { it.jsonPrimitive.content } == keys)
                    simulations.incrementAndGet()
                    buildJsonObject {
                        put("err", JsonNull)
                        put("logs", JsonArray(emptyList()))
                        put("unitsConsumed", 60_000)
                        put("accounts", JsonArray(listOf(sol(rent), sol(rent + amount - shortBy))))
                    }
                }
                else -> throw AssertionError("Unexpected network operation")
            }
            buildJsonObject {
                put("jsonrpc", "2.0")
                put("id", call.getValue("id"))
                put("result", buildJsonObject {
                    put("context", buildJsonObject { put("slot", snapshot.slot + 1) })
                    put("value", result)
                })
            }.toString()
        }
        // Await the IO dispatcher here so Compose's controlled test clock only advances the UI.
        return runBlocking { simulateVault(SolanaRpc(pair.primary, pair.secondary, transport), snapshot, instructions, owner) }
    }
}
