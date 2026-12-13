package com.opensquadron.app.feature.activity

import com.opensquadron.app.data.live.ExecutionCursor
import com.opensquadron.app.data.live.ExecutionPage
import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.members.USD_COIN
import java.io.File
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

/** Mirrors the four public desktop Activity fixtures, using the same contract accounts.
 * The account checks here are synthetic. The app's real page, row and file projections run below. */
internal class ActivityOrders {
    private val root = File(requireNotNull(System.getProperty("opensquadron.repoRoot")), "packages/contracts/fixtures/core")
    val group = ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", File(root, "snapshot.json").readText())
    private val base = ContractJson.decode<List<ProposalView>>("ProposalView[]", File(root, "proposals.json").readText())
        .single { it.index.value == "4" }
    val scope = ActivityScope(group.multisig)
    val usdc = AssetRef(AssetMint(USD_COIN), "FORGED_SYMBOL", 6)
    private fun order(market: String, index: Int, size: String, funding: String) = DecodedActionPerpOpen(
        venue = VenueId.V_jupiter, account = group.members[index].key, side = Side.V_short, market = market,
        sizeUsd = Exact(size), limitPrice = Exact("135.000001"), settle = SettleMode.V_keeper,
        collateral = DecodedActionPerpOpenCollateral(usdc, Exact(funding)),
    )
    val sol = order("SOL", 0, "14.97", "5")
    val btc = order("BTC", 1, "17.123456", "7.000001")
    val payment = DecodedActionTransfer(asset = AssetRef(AssetMint("SOL"), "FORGED", 9),
        from = group.vaults.first().address, to = group.members[2].key, amount = Exact("9007199.254740993"))
    val unknown = DecodedActionUnknown(programId = group.members[3].key, accounts = emptyList(), dataHex = "deadbeef")
    val contacts = listOf(Contact(payment.to, "PRIVATE_CONTACT"))
    val labels = mapOf("p/599" to "\t=PRIVATE_NOTE")
    val providers = listOf("https://one.test/private-url", "https://two.test/")
    fun view(index: String, vararg actions: DecodedAction): ProposalView {
        val id = group.multisig.value
        val pdas = ProposalViewPdas(Address(SquadsPda.transaction(id, index).pubkey),
            Address(SquadsPda.proposal(id, index).pubkey))
        val read = VerifiedRead(listOf(group.multisig, pdas.proposal, pdas.transaction).map {
            VerifiedReadAccountsItem(it, "a".repeat(64), 100L)
        }, providers, true)
        return base.copy(index = U64(index), status = ProposalStatus.V_executed,
            statusAt = 1_796_385_600_000L + index.toLong(), vaultIndex = 0, pdas = pdas, read = read,
            actions = actions.toList(), memo = "PRIVATE_MEMO")
    }

    val single = view("600", sol)
    val pair = view("599", sol, btc)
    val active = view("598", btc, sol).copy(status = ProposalStatus.V_active)
    val mixed = view("597", payment, DecodedActionMemo(detail = "PRIVATE_MEMO"), btc, unknown)
    val page = ExecutionPage(group.multisig, U64("600"), listOf(single, pair, mixed),
        scanned = 5, absent = 1, incomplete = emptyList(), otherStatuses = 1,
        next = ExecutionCursor(group.multisig, U64("600"), U64("595"), 100, providers, "finalized"),
        read = single.read)
    val window = ActivityWindow(scope).append(page)
}

class ActivityTradeFixtureTest {
    @Test fun oneRecordPerExecutedProposalFromTheSharedOrderFixture() {
        val fixture = ActivityOrders()
        val window = fixture.window
        assertEquals(1, window.absent)
        assertEquals(1, window.otherStatuses)
        assertEquals(listOf("600", "599", "597"), window.rows.map { requireNotNull(it.proposal).index.value })
        assertFails { fixture.active.executionLine() }
        val lines = ActivityFilters().apply(window.rows, fixture.contacts, fixture.labels)
        for ((prefix, selected) in listOf("single" to lines.take(1), "composite" to lines)) {
            for (format in LedgerFormat.entries) {
                val body = LedgerExport(fixture.scope, selected, format, window.coverage()).asText()
                saveSyntheticReport("$prefix.${format.extension}", body.toByteArray())
                for (marker in listOf("PRIVATE_", "FORGED", "deadbeef", "private-url")) assertFalse(marker in body)
                if (format == LedgerFormat.JSON) {
                    val rows = Json.parseToJsonElement(body).jsonObject.getValue("rows").jsonArray
                    assertEquals(selected.size, rows.size)
                    assertEquals(JsonPrimitive("600"), rows.last().jsonObject["proposal"])
                    assertEquals(JsonPrimitive("5000000"), rows.last().jsonObject["raw_amount"])
                }
            }
        }
    }
}
