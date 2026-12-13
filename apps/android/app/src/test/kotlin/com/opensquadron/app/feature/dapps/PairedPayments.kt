package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.*
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Base64
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.assertEquals
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import opensquadron.chaincore.tx.create.TransferProposal
import opensquadron.chaincore.tx.wire.AddressLookupTable
import opensquadron.chaincore.tx.wire.Base58
import opensquadron.chaincore.tx.wire.SolanaWire

private fun JsonObject.field(key: String) = getValue(key).jsonPrimitive.content

/** The same unsigned packets and table metadata as our desktop importer. */
internal object PairedPayments {
    private val source = requireNotNull(javaClass.getResourceAsStream("/dapps/site-payments-lookups.json")).use { it.readBytes() }
    val fixture = Json.parseToJsonElement(source.decodeToString()).jsonObject
    val tables = fixture.getValue("tables").jsonArray.map { it.jsonObject }
    val keys = tables.map { it.field("address") }
    init {
        assertEquals("bb7a39d1fcfcd3fc26eba13cd1338af605aa3c86fa6e579851cf9e7851f23cbb", TransferProposal.sha256Hex(source))
        assertEquals(2, tables.size)
    }

    fun frame(name: String) = fixture.getValue(name).jsonObject

    fun wire(name: String): ByteArray {
        val frame = frame(name)
        val wire = Base64.getDecoder().decode(frame.field("transaction"))
        assertEquals(frame.field("transactionSha256"), TransferProposal.sha256Hex(wire))
        assertEquals(frame.field("messageSha256"), TransferProposal.sha256Hex(wire.copyOfRange(65, wire.size)))
        return wire
    }

    fun sol(): SitePaymentFixture {
        val raw = wire("sol")
        val lines = SitePayments.lines
        val bank = TransferFixture(amount = lines.first().amountRaw, extra = lines.drop(1),
            recipient = Address(lines.first().recipient), createKey = fixture.field("createKey"),
            repeatedRequest = TransferProposal.sha256Hex(raw))
        return withTables(bank, raw)
    }

    /** WEB-22's unsigned vector combines a SOL payment, two ATA setups and three checked token payments. */
    fun mixed(): SitePaymentFixture {
        val packet = wire("mixed")
        val row = frame("mixed")
        val token = TransferAsset.Token(row.field("mint"), row.field("decimals").toInt(), row.field("tokenProgram"), false)
        val paid = row.getValue("payments").jsonArray.map { it.jsonObject }
        val creates = row.getValue("creates").jsonArray.map { it.jsonPrimitive.content }.toMutableSet()
        val more = paid.drop(1).map {
            assertEquals(token.mint, it.field("mint"))
            TransferLine(it.field("owner"), it.field("raw"), creates.remove(it.field("account")), token)
        }
        val hash = TransferProposal.sha256Hex(packet)
        val bank = TransferFixture(amount = paid.first().field("raw"), extra = more, mixedRequest = hash,
            recipient = Address(paid.first().field("owner")), createKey = fixture.field("createKey"), repeatedRequest = hash)
        assertEquals(row.field("source"), bank.p.sources.getValue(token))
        assertEquals(paid.map { it.field("account") }, bank.p.destinations)
        assertEquals(row.field("inlineCompactSha256"), bank.p.intent().payloadHash)
        return withTables(bank, packet)
    }

    private fun withTables(bank: TransferFixture, raw: ByteArray): SitePaymentFixture {
        assertEquals(fixture.field("multisig"), bank.p.multisig)
        assertEquals(fixture.field("vault"), bank.p.vault)
        for (table in tables) {
            val key = table.field("address")
            val data = Base64.getDecoder().decode(table.field("dataB64"))
            assertEquals(table.field("dataHash"), TransferProposal.sha256Hex(byteArrayOf(1) + data))
            bank.rows[key] = AccountInfo(Address(key), Address(table.field("owner")), U64(table.field("lamports")),
                table.field("executable").toBooleanStrict(), table.field("dataB64"), table.field("slot").toLong())
        }
        return SitePaymentFixture(bank, raw, PaymentPair(bank))
    }

    fun spl(): SitePaymentFixture {
        val p = SitePayments.token().bank.p
        val first = AddressLookupTable(BrowserFixtures.key(8),
            listOf(p.source, p.payments[0].recipient, p.destinations[1]))
        val second = AddressLookupTable(BrowserFixtures.key(10),
            listOf(p.payments[2].recipient, p.destinations[0], (p.asset as opensquadron.chaincore.tx.create.TransferAsset.Token).mint,
                p.destinations[2]))
        val descriptors = listOf(first, second)
        val packet = SolanaWire.v0(p.vault, BrowserFixtures.key(55), p.innerInstructions(), descriptors).wire
        val bank = TransferFixture(p.asset, p.amountRaw, extra = p.payments.drop(1),
            repeatedRequest = TransferProposal.sha256Hex(packet))
        for (descriptor in descriptors) {
            val data = ByteBuffer.allocate(56 + descriptor.addresses.size * 32).order(ByteOrder.LITTLE_ENDIAN)
            data.putInt(1).putLong(-1L).putLong(3_999L)
            data.position(56)
            descriptor.addresses.forEach { data.put(Base58.publicKey(it)) }
            bank.rows[descriptor.key] = bank.account(descriptor.key, 2_000_000L, LookupTables.PROGRAM_ID, data.array())
        }
        return SitePaymentFixture(bank, packet, PaymentPair(bank))
    }
}

/** Two distinct transports behind the application's real paired account reader.
 * Simulations and wallet responses remain in the local bank. */
internal class PaymentPair(val bank: TransferFixture) : TransferRpc by bank {
    val reads = ConcurrentLinkedQueue<Pair<String, List<String>>>()
    var secondary: (String, AccountInfo?) -> AccountInfo? = { _, row -> row }
    var primarySlot = bank.hash.slot
    var secondSlot = bank.hash.slot
    var omitSecondary = false
    var wrongNetwork = false

    private val dual = DualTransferRpc(bank.pair, RpcTransport { uri, body ->
        val request = Json.parseToJsonElement(body).jsonObject
        val first = uri.toString() == bank.pair.primary
        val result = when (val method = request.field("method")) {
            "getGenesisHash" -> JsonPrimitive(if (!first && wrongNetwork) "wrong" else MAINNET_GENESIS)
            "getMultipleAccounts" -> {
                val addresses = request.getValue("params").jsonArray.first().jsonArray.map { it.jsonPrimitive.content }
                reads.add(uri.toString() to addresses)
                val rows = addresses.map { key ->
                    val row = if (first) bank.rows[key] else secondary(key, bank.rows[key])
                    if (row == null) JsonNull else buildJsonObject {
                        put("data", JsonArray(listOf(JsonPrimitive(row.dataB64), JsonPrimitive("base64"))))
                        put("owner", row.owner.value)
                        put("lamports", row.lamports.value.toLong())
                        put("executable", row.executable)
                        put("rentEpoch", 0)
                    }
                }
                buildJsonObject {
                    put("context", buildJsonObject { put("slot", if (first) primarySlot else secondSlot) })
                    put("value", JsonArray(if (!first && omitSecondary) rows.dropLast(1) else rows))
                }
            }
            else -> error("unexpected RPC $method")
        }
        buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", request.getValue("id"))
            put("result", result)
        }.toString()
    })

    override suspend fun mainnet() = dual.mainnet()
    override suspend fun verified(addresses: List<String>, minSlot: Long) = dual.verified(addresses, minSlot)
}
