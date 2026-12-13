package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.addressbook.Contact
import com.opensquadron.app.feature.health.scanCoverage
import com.opensquadron.app.feature.limits.recordedWindow
import com.opensquadron.app.feature.members.RecentProposal
import java.io.StringWriter
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.model.*
import org.junit.Test

class ActivityModelTest {
    private val h = ActivityHarness()
    private val eastern = ZoneId.of("America/New_York")

    @Test fun rawAmountsAreBoundedBeforeFormattingAndSymbolsCannotClaimAnotherIdentity() {
        val max = h.sol.amount(Exact("18446744073.709551615"), "Transfer")
        assertEquals("18446744073709551615", max.raw.toString())
        assertEquals("18446744073.709551615 SOL", max.display)
        assertEquals("0.000001 USDC", h.usd.amount(Exact("0.0000010"), "Transfer").display)
        val other = AssetRef(AssetMint(h.f.other), "SOL", 2)
        assertFalse("SOL" in other.amount(Exact("1.20"), "Swap").display)
        assertFails { h.sol.copy(decimals = 8).amount(Exact("1"), "Swap") }
        assertFails { h.usd.copy(decimals = 9).amount(Exact("1"), "Swap") }
        assertFails { other.copy(decimals = -1).amount(Exact("1"), "Swap") }
        assertFails { other.copy(decimals = Long.MAX_VALUE).amount(Exact("1"), "Swap") }
        for (bad in listOf("18446744073.709551616", "0.0000000001", "-1.0", "1" + "0".repeat(5000))) {
            assertFails { h.sol.amount(Exact(bad), "Transfer") }
        }
    }

    @Test fun swapUsesTheSoldAmountAndPositionsUseOnlyActualCollateral() {
        val swap = DecodedActionSwap(sell = h.usd, buy = h.sol, sellAmount = Exact("7.000001"),
            minBuyAmount = Exact("2.4"), route = "Untrusted counterparty")
        val sell = h.view(action = swap).executionLine()
        assertEquals("7.000001 USDC", sell.token)
        assertEquals("Swap input", sell.amount?.role)
        assertNull(sell.recipient)
        assertFalse("Untrusted" in sell.title)
        val position = DecodedActionPerpOpen(
            venue = VenueId.V_jupiter, market = "Untrusted market", side = Side.V_long,
            sizeBase = Exact("1000000"), sizeUsd = Exact("800000"), limitPrice = Exact("35"),
            settle = SettleMode.V_keeper, account = h.source,
        )
        val exposure = h.view(action = position).executionLine()
        assertEquals(EntryKind.Position, exposure.kind)
        assertTrue(exposure.keeper)
        assertNull(exposure.amount)
        val open = h.view(action = position.copy(collateral = DecodedActionPerpOpenCollateral(h.sol, Exact("0.09"))))
        assertEquals("0.09 SOL", open.executionLine().token)
        val close = DecodedActionPerpClose(
            venue = VenueId.V_jupiter, market = "Unsafe", side = Side.V_short, sizeUsd = Exact("999"),
            limitPrice = Exact("9100"), settle = SettleMode.V_sync, account = h.source,
            collateral = DecodedActionPerpCloseCollateral(h.usd, Exact("7")),
        )
        assertEquals("7 USDC", h.view(action = close).executionLine().token)
    }

    @Test fun unsignedIndicesStayExactAcrossSearchAndOrdering() {
        val one = h.view("9007199254740993", vault = 3).executionLine()
        val two = h.view("9007199254740994", vault = 4).executionLine()
        val rows = listOf(one, two).sortedWith(executionOrder)
        assertEquals(two, rows.first())
        val contacts = listOf(Contact(h.source, "Office"), Contact(h.recipient, "Supplier"))
        val labels = mapOf(one.key to "Taxi")
        fun find(value: String) = ActivityFilters(search = value).apply(rows, contacts, labels)
        assertEquals("Supplier", find("office").first().recipientName)
        assertEquals("Office", find("SUPPLIER").first().sourceName)
        assertEquals(one, find("taxi").single().row)
        assertEquals(one, find("#9007199254740993").single().row)
        assertTrue(find("#9007").isEmpty())
        assertTrue(find(h.source.value.lowercase()).isEmpty())
        assertEquals(2, find(h.source.value).size)
        assertEquals(1, ActivityFilters(vault = 3).apply(rows, contacts, labels).size)
        assertTrue(ActivityFilters(kind = EntryKind.Swap).apply(rows, contacts, labels).isEmpty())
        assertFails { h.view().copy(status = ProposalStatus.V_approved).executionLine() }
        assertFails { h.view().copy(read = h.view().read.copy(match = false)).executionLine() }
    }

    @Test fun documentsContainOnlyTheSelectedEntriesOldestFirstWithNoGuessedPricesOrSignatures() {
        val first = h.view("2", 1_700_000_000_000L).executionLine()
        val second = h.view("9007199254740993", 1_800_000_000_000L).executionLine()
        val subset = ActivityFilters(vault = 0).apply(
            listOf(second, first, h.view("3", vault = 2).executionLine()),
            listOf(Contact(h.recipient, "=SUM(3,2)"), Contact(h.source, "Inc \"A\"")),
            mapOf(first.key to "＠test"),
        )
        fun export(format: LedgerFormat) = StringWriter().also {
            LedgerExport(h.scope, subset, format, "2 checked", includeLabels = true).write(it)
        }.toString()
        val csv = export(LedgerFormat.CSV)
        val cells = csv.trim().split("\r\n")
        assertEquals(3, cells.size)
        assertTrue(cells[1].startsWith("2,2023-11-14T22:13:20Z,send,Transfer,"))
        assertTrue(cells.last().startsWith("9007199254740993,"))
        assertTrue("\"'=SUM(3,2)\"" in csv)
        assertTrue("'＠test" in csv)
        assertTrue("\"Inc \"\"A\"\"\"" in csv)
        val json = Json.parseToJsonElement(export(LedgerFormat.JSON)).jsonObject
        assertEquals(JsonPrimitive(h.f.id), json["multisig"])
        val rows = json.getValue("rows").jsonArray
        assertEquals(2, rows.size)
        val row = rows[0].jsonObject
        assertEquals(JsonPrimitive("1.000000001"), row["amount"])
        assertEquals(JsonPrimitive("1000000001"), row["raw_amount"])
        assertEquals(JsonPrimitive(h.source.value), row["source"])
        assertEquals(JsonPrimitive("=SUM(3,2)"), row["recipient_name"])
        for (name in listOf("usd", "usd_price_at", "fill_signature", "transaction_signature")) assertEquals(JsonNull, row[name])
        assertFails { LedgerExport(h.scope.copy(squadron = h.f.actor), subset, LedgerFormat.JSON, "") }
        assertFails { LedgerExport(h.scope, subset, LedgerFormat.CSV, "").write(StringWriter()) { false } }
    }

    @Test fun spreadsheetGuardsCoverWhitespaceInvisibleCharactersAndFullWidthPrefixes() {
        for (unsafe in listOf("=2", "-1", "＋SUM()", "@here", "\uFEFF\u200B @here", "  +3", "\tcmd", "＠test", "－9", "＝3")) {
            assertEquals("'$unsafe", csvCell(unsafe))
        }
        assertEquals("\"a\nb\"", csvCell("a\nb"))
        assertEquals("", csvCell(null))
        assertEquals("plain", csvCell("plain"))
    }

    @Test fun daylightSavingChangesTheLocalClockWithoutChangingTheRecorded24Hours() {
        val start = Instant.parse("2026-03-07T17:00:00Z")
        val window = assertNotNull(recordedWindow(start.epochSecond.toString(), 1))
        assertEquals(86_400, window.end.epochSecond - window.start.epochSecond)
        val display = window.interval(eastern, Locale.US)
        assertTrue("12:00" in display && "1:00" in display, display)
        assertTrue("Mar 7" in display && "Mar 8" in display, display)
        assertTrue("12:00" in localDateTime(start.toEpochMilli(), eastern, Locale.US))
        assertTrue("1:00" in localDateTime(window.end.toEpochMilli(), eastern, Locale.US))
        assertEquals("Time unavailable", localDateTime(null, eastern, Locale.US))
        assertNull(recordedWindow("0", 1))
        assertNull(recordedWindow("1800000000", 0))
        assertNull(recordedWindow("253402300799", 1))
        assertNull(recordedWindow("-1", 1))
        assertEquals(start.plusSeconds(30L * 86_400), recordedWindow(start.epochSecond.toString(), 3)?.end)
    }

    @Test fun coverageCountsMissingNumbersAndNeverTreatsUnavailableHistoryAsZero() {
        val id = h.f.id
        val snapshot = h.f.snapshot.copy(roster = h.f.roster.copy(transactionIndex = "45"))
        h.pair("44")
        val info = requireNotNull(h.records[opensquadron.chaincore.tx.wire.SquadsPda.proposal(id, "44").pubkey])
        val proposal = SquadsAccounts.decode(info.owner.value, java.util.Base64.getDecoder().decode(info.dataB64), "Proposal")
            as ProposalAccount
        val record = RecentProposal("44", proposal, stale = false, isConfig = false, nonce = null)
        val check = scanCoverage(snapshot.copy(recent = listOf(record)))
        assertEquals(31, check.missing)
        assertTrue("#14–#45" in check.proposals)
        assertTrue("Older proposals" in check.proposals)
        assertTrue("1 unresolved" in check.instructions)
        assertEquals("Proposal history unavailable.", scanCoverage(snapshot.copy(recent = null)).proposals)
        assertEquals("No proposal numbers assigned yet.", scanCoverage(h.f.snapshot).proposals)
    }

    @Test fun aDelayedCompletionCannotReplaceARefreshOrFollowAnotherWallet() = runBlocking<Unit> {
        var current = true
        var count = 0
        val waiting = CompletableDeferred<Unit>()
        val source = object : ActivitySource {
            override suspend fun load(previous: ActivityWindow): ActivityWindow {
                val id = ++count
                if (id == 1) withContext(NonCancellable) { waiting.await() }
                return previous.copy(rows = listOf(h.view(id.toString()).executionLine()))
            }
            override suspend fun detail(window: ActivityWindow, entry: HistoryEntry): HistoryDetail = error("Unexpected detail")
        }
        val feed = ActivityFeed(h.scope, source, this) { current }
        feed.load()
        yield()
        feed.load()
        yield()
        waiting.complete(Unit)
        yield()
        assertEquals("2", feed.window.rows.single().proposal?.index?.value)
        feed.load()
        current = false
        yield()
        assertTrue(feed.window.rows.isEmpty())
        assertFalse(feed.loaded)
    }
}
