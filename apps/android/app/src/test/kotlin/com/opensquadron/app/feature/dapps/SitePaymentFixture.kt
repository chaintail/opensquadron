package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.send.ImportedTransfer
import com.opensquadron.app.feature.send.TransferFixture
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.TransferWorkflow
import com.opensquadron.app.feature.send.USDC
import com.opensquadron.app.feature.send.otherPayee
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshotVaultsItem
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.create.TransferLine
import opensquadron.chaincore.tx.create.TransferProposal

/** Same public, unsigned legacy/v0 pair exercised by the web importer. */
internal object SitePayments {
    private val source = requireNotNull(javaClass.getResourceAsStream("/dapps/site-payments.json")).use { it.readBytes() }
    val vector = Json.parseToJsonElement(source.decodeToString()).jsonObject
    fun JsonObject.field(name: String) = getValue(name).jsonPrimitive.content
    val lines = vector.getValue("payments").jsonArray.map {
        TransferLine(it.jsonObject.field("recipient"), it.jsonObject.field("raw"))
    }
    init {
        assertEquals("616f4b68486ab44209d299172f6aca48581e177c75b7731cb25107957eeb6463", TransferProposal.sha256Hex(source))
    }

    fun web(version: String = "v0"): SitePaymentFixture {
        val frame = vector.getValue(version).jsonObject
        val bytes = Base64.getDecoder().decode(frame.field("transaction"))
        val hash = TransferProposal.sha256Hex(bytes)
        assertEquals(frame.field("transactionSha256"), hash)
        val bank = TransferFixture(amount = lines.first().amountRaw, extra = lines.drop(1),
            recipient = Address(lines.first().recipient), createKey = vector.field("createKey"), repeatedRequest = hash)
        assertEquals(vector.field("multisig"), bank.p.multisig)
        assertEquals(vector.field("vault"), bank.p.vault)
        assertEquals(vector.field("vaultIndex").toInt(), bank.p.vaultIndex)
        assertEquals(vector.field("totalRaw"), bank.p.totalRaw)
        assertEquals(frame.field("compactSha256"), TransferProposal.sha256Hex(bank.p.compactMessage()))
        return SitePaymentFixture(bank, bytes)
    }

    fun token(extended: Boolean = false): SitePaymentFixture {
        val asset = if (extended) TransferAsset.Token(BrowserFixtures.key(76), 6, CreateBuilder.TOKEN_2022_PROGRAM, true)
            else TransferAsset.Token(USDC, 6, CreateBuilder.TOKEN_PROGRAM, true)
        val extra = listOf(
            TransferLine(otherPayee(2), "101"),
            TransferLine(otherPayee(3), "1723", true),
            TransferLine(TransferFixture().recipient.value, "100"),
        )
        fun bank(hash: String) = TransferFixture(asset, "1000000", extra = extra, repeatedRequest = hash)
        val packet = BrowserFixtures.packet(bank("0".repeat(64)).p)
        return SitePaymentFixture(bank(TransferProposal.sha256Hex(packet)), packet)
    }
}

internal class SitePaymentFixture(
    val bank: TransferFixture,
    val packet: ByteArray = BrowserFixtures.packet(bank.p),
    val rpc: TransferRpc = bank,
) {
    private val scope = bank.scope
    val vault = BrowserVault(scope.multisig, scope.vaultIndex, scope.vault)
    val site = requireNotNull(BrowserAddress.parse("https://pay.example.org/checkout"))
    var live = true
    var clock = 50L
    val snapshot = BrowserFixtures.squad.copy(
        multisig = scope.multisig, transactionIndex = U64((bank.p.index.toLong() - 1).toString()),
        members = listOf(BrowserFixtures.squad.members.first { it.initiate }.copy(key = scope.creator)),
        vaults = listOf(SquadronSnapshotVaultsItem(scope.vaultIndex.toLong(), scope.vault)), threshold = 1L,
        createKey = bank.createKey?.let { Address(it) } ?: BrowserFixtures.squad.createKey, slot = bank.hash.slot,
    )
    val visit = BrowserVisit(site, vault, scope.creator, { live }, { clock })
    val replies = mutableListOf<String>()
    val last get() = Json.parseToJsonElement(replies.last()).jsonObject
    lateinit var call: SiteCall
    lateinit var transfer: BrowserTransfer
    lateinit var request: ImportedTransfer
    val workflow = TransferWorkflow(rpc, bank, bank, bank, { it == bank.scope && bank.active }, { bank.now })

    init {
        visit.visible = true
        visit.start(site.url)
        visit.commit(site.url, site.url)
    }

    fun receive(text: String) = visit.receive(site.url, site.origin, true, text) { replies.add(it) }

    suspend fun offer() {
        if (visit.pending == null) receive(BrowserFixtures.connect)
        visit.consent(assertNotNull(visit.pending))
        val session = last.getValue("payload").jsonObject.getValue("session").jsonPrimitive.content
        receive(BrowserFixtures.propose(session, packet, bank.p.vault))
        call = assertNotNull(visit.pending)
        val resolved = BrowserPacket.read(packet, vault.address, rpc, snapshot.slot)
        transfer = BrowserTransfer.parse(resolved, vault, scope.creator, snapshot) { keys ->
            val rows = rpc.verified(keys, maxOf(snapshot.slot, resolved.transferLookups?.slot ?: 0))
            keys.map { rows[it] }
        }
        request = visit.importedTransfer(call, transfer)
        visit.offer(call, transfer)
        assertEquals(bank.p, transfer.proposal)
    }

    suspend fun preview() = request.preview(scope, rpc, workflow)
}
