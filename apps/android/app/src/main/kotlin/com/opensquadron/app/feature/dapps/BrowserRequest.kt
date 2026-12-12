package com.opensquadron.app.feature.dapps

import java.util.Base64
import java.util.UUID
import kotlinx.serialization.json.*
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.SquadsPda

internal sealed interface BrowserRequest {
    data object Connect : BrowserRequest
    class Disconnect(val session: String) : BrowserRequest
    class Propose(val session: String, val account: String, raw: ByteArray) : BrowserRequest {
        private val packet = raw.copyOf()
        val bytes get() = packet.copyOf()
        val requestId = fingerprint(packet)
    }

    companion object {
        /** Accept only the flat string messages our shared wallet sends. Reject duplicate and
         * escaped keys, control characters and deeply nested JSON before entering a decoder. */
        fun read(text: String): BrowserRequest {
            enforce(text.length in 2..2304 && text.all { it.code in 32..126 })
            enforce(text.first() == '{' && text.last() == '}' &&
                text.substring(1, text.lastIndex).none { it in "{}[]\\" })
            val body = Json.parseToJsonElement(text).jsonObject
            enforce(body.toString() == text)
            fun field(name: String) = (body[name] as? JsonPrimitive)?.takeIf { it.isString }?.content
                ?: throw BrowserRefusal(BrowserIssue.Wire)
            fun token(): String {
                val raw = field("session")
                enforce(raw.length == 36 && runCatching { UUID.fromString(raw).toString() == raw }.getOrDefault(false),
                    BrowserIssue.Session)
                return raw
            }
            return when (field("action")) {
                "connect" -> {
                    enforce(body.keys == setOf("action"))
                    Connect
                }
                "disconnect" -> {
                    enforce(body.keys == setOf("action", "session"))
                    Disconnect(token())
                }
                "propose" -> {
                    enforce(body.keys == setOf("action", "session", "chain", "account", "transaction"))
                    enforce(field("chain") == "solana:mainnet", BrowserIssue.Network)
                    val account = field("account")
                    enforce(account.length in 32..44)
                    Base58.publicKey(account)
                    val encoded = field("transaction")
                    enforce(encoded.length in 4..1644)
                    val packet = Base64.getDecoder().decode(encoded)
                    enforce(packet.size in 1..1232 && Base64.getEncoder().encodeToString(packet) == encoded)
                    Propose(token(), account, packet)
                }
                else -> throw BrowserRefusal(BrowserIssue.Unsupported)
            }
        }
    }
}

internal class ProposalReceipt(val index: String, val proposal: String, val confirmed: Boolean, val swap: Boolean = false) {
    fun matches(vault: BrowserVault): Boolean = runCatching {
        index.matches(Regex("[1-9][0-9]{0,19}")) && index.toULongOrNull() != null &&
            SquadsPda.proposal(vault.multisig.value, index).pubkey == proposal
    }.getOrDefault(false)
}

internal object SiteReply {
    fun issue(reason: BrowserIssue) = buildJsonObject { put("error", reason.description) }.toString()
    fun connected(vault: BrowserVault, session: String) = buildJsonObject {
        putJsonObject("payload") {
            put("address", vault.address.value)
            putJsonArray("publicKey") { Base58.publicKey(vault.address.value).forEach { add(it.toInt() and 255) } }
            put("session", session)
        }
    }.toString()
    fun disconnected() = buildJsonObject { putJsonObject("payload") {} }.toString()
    fun proposal(result: ProposalReceipt) = buildJsonObject {
        putJsonObject("payload") {
            put("status", if (result.confirmed) "submitted" else "pending")
            put("index", result.index)
            put("proposal", result.proposal)
        }
    }.toString()
}
