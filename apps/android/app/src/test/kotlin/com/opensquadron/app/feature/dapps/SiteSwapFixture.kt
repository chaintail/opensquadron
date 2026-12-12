package com.opensquadron.app.feature.dapps

import com.opensquadron.app.feature.swap.ImportedSwap
import com.opensquadron.app.feature.swap.SwapBalances
import com.opensquadron.app.feature.swap.SwapBank
import com.opensquadron.app.feature.swap.swapTable
import kotlin.test.assertNotNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal val SwapBank.vault get() = BrowserVault(scope.multisig, scope.vaultIndex, Address(scope.vault))
internal val SwapBank.assets get() = SwapBalances(listOf(order.sell, order.buy), base.hash.slot, true, false)

internal fun SwapBank.packet(
    instructions: List<TransactionInstruction> = quote.instructions(),
    block: String = base.hash.hash,
): ByteArray = SolanaWire.v0(scope.vault, block, instructions, tables).wire

internal suspend fun SwapBank.parseRequest(raw: ByteArray = packet()): ImportedSwap {
    val packet = BrowserPacket.read(raw, vault.address) { ids ->
        val paired = verified(ids, base.hash.slot)
        ids.map { paired.swapTable(it) }
    }
    return packet.swap(scope, assets)
}

internal class SiteSwapFixture(val bank: SwapBank = SwapBank()) {
    var current = true
    var now = 12L
    val site = BrowserFixtures.site
    val visit = BrowserVisit(site, bank.vault, bank.scope.member, { current }, { now })
    val replies = mutableListOf<String>()
    val last get() = Json.parseToJsonElement(replies.last()).jsonObject
    val session: String

    init {
        visit.visible = true
        visit.start(site.url)
        visit.commit(site.url, site.url)
        receive(BrowserFixtures.connect)
        visit.consent(assertNotNull(visit.pending))
        session = last.getValue("payload").jsonObject.getValue("session").jsonPrimitive.content
    }

    fun receive(text: String) {
        visit.receive(site.url, site.origin, true, text) { replies.add(it) }
    }

    fun request(bytes: ByteArray) = receive(BrowserFixtures.propose(session, bytes, bank.scope.vault))

    suspend fun offer(bytes: ByteArray = bank.packet()): Pair<SiteCall, ImportedSwap> {
        request(bytes)
        val call = assertNotNull(visit.pending)
        val imported = bank.parseRequest(bytes)
        visit.offer(call, imported)
        bank.current = { visit.matches(call, imported) }
        return call to imported
    }
}
