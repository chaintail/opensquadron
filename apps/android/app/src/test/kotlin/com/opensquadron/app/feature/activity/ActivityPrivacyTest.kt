package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.addressbook.Contact
import java.io.File
import java.io.StringWriter
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.Exact
import org.junit.Test

/** Only these synthetic report bodies are consumed by the independent CSV and JSON parser. */
internal fun saveSyntheticReport(name: String, data: ByteArray) {
    require(name.matches(Regex("[a-z-]+\\.(csv|json)")))
    val root = requireNotNull(System.getProperty("opensquadron.repoRoot"))
    val folder = File(root, "apps/android/app/build/reports/activity-fixtures")
    folder.mkdirs()
    File(folder, name).writeBytes(data)
}

internal fun LedgerExport.asText(): String = StringWriter().also { write(it) }.toString()

class ActivityPrivacyTest {
    private val h = ActivityHarness()
    private val contacts = listOf(
        Contact(h.source, "Private treasury α"), Contact(h.recipient, "=Private, \"Other\""),
        Contact(h.f.actor, "Private signer"), Contact(Address(h.f.other), "Private nested"),
    )
    private val primary = h.view("9007199254740993", action = h.send.copy(amount = Exact("18446744073.709551615"))).executionLine()
    private val payments = h.view("4", vault = 255).copy(actions = listOf(
        h.send, h.send.copy(to = Address(h.f.other), asset = h.usd, amount = Exact("0.000001")), h.send,
    )).executionLine()
    private val labels = mapOf(primary.key to "＠Private note", payments.key to "Private split")
    private val rows = ActivityFilters().apply(listOf(primary, payments), contacts, labels)

    @Test fun defaultLedgerKeepsPublicNumbersAndRepeatedLinesWithoutCopyingAnyLocalAlias() {
        assertEquals("Private signer", rows.first().creatorName)
        assertEquals("Private treasury α", rows.first().sourceName)
        assertEquals("＠Private note", rows.first().label)
        assertEquals(3, payments.payments?.lines?.size)
        for (format in LedgerFormat.entries) {
            val ledger = LedgerExport(h.scope, rows, format, "2 checked")
            val body = ledger.asText()
            saveSyntheticReport("default.${format.extension}", body.toByteArray())
            assertFalse(ledger.includeLabels)
            assertTrue(ledger.rows.all { it == DisplayLine(it.row, null, null, null, null) })
            assertFalse("Private" in body)
            assertFalse("Private" in ledger.name)
            for (key in listOf(h.source.value, h.f.actor.value, h.recipient.value, h.f.other, h.f.id)) assertTrue(key in body)
            assertTrue("9007199254740993" in body)
            assertTrue("18446744073709551615" in body)
            assertTrue("Vault 255" in body)
            assertFalse("Fake name" in body)
            if (format == LedgerFormat.JSON) {
                val entries = Json.parseToJsonElement(body).jsonObject.getValue("rows").jsonArray
                assertEquals(JsonPrimitive(h.recipient.value), entries.last().jsonObject["counterparty"])
                val lines = entries.first().jsonObject.getValue("payment_lines").jsonArray
                assertEquals(lines.first(), lines.last())
                assertEquals(JsonPrimitive(h.f.other), lines[1].jsonObject["destination"])
                assertEquals(JsonPrimitive("0.000001"), lines[1].jsonObject["amount"])
                for (row in entries) for (field in listOf("label", "source_name", "recipient_name", "creator_name")) {
                    assertEquals(JsonNull, row.jsonObject[field])
                }
            }
        }
    }

    @Test fun explicitlyNamedFilesRetainFormulaProtectionAndDoNotChangeSearchOrTheNextFile() {
        for (format in LedgerFormat.entries) {
            val body = LedgerExport(h.scope, rows, format, "2 checked", includeLabels = true).asText()
            saveSyntheticReport("named.${format.extension}", body.toByteArray())
            for (marker in listOf("Private treasury α", "Private signer", "Private split")) assertTrue(marker in body)
            if (format == LedgerFormat.CSV) {
                assertTrue("\"'=Private, \"\"Other\"\"\"" in body)
                assertTrue("'＠Private note" in body)
            }
            assertFalse("Private" in LedgerExport(h.scope, rows, format, "2 checked").asText())
        }
        assertEquals(payments, ActivityFilters("Private nested").apply(listOf(primary, payments), contacts, labels).single().row)
        assertEquals(primary, ActivityFilters("Private note").apply(listOf(primary, payments), contacts, labels).single().row)
        assertEquals("=Private, \"Other\"", rows.first().recipientName)
    }

    @Test fun textualMatchesToAContactNameDoNotErasePublicAddressesOrDecodedTitles() {
        val collisions = listOf(Contact(h.recipient, h.source.value), Contact(h.source, primary.title))
        val rows = ActivityFilters().apply(listOf(primary), collisions, mapOf(primary.key to h.recipient.value))
        val text = LedgerExport(h.scope, rows, LedgerFormat.JSON, "1 checked").asText()
        val row = Json.parseToJsonElement(text).jsonObject.getValue("rows").jsonArray.single().jsonObject
        assertEquals(JsonPrimitive(h.source.value), row["source"])
        assertEquals(JsonPrimitive(primary.title), row["title"])
        assertEquals(JsonPrimitive(h.recipient.value), row["counterparty"])
        assertEquals(JsonNull, row["label"])
        assertEquals(JsonNull, row["source_name"])
        assertEquals(JsonNull, row["recipient_name"])
    }

    @Test fun accountHistoryKeepsItsSignatureBlockAndSignedRawAmounts() {
        val scope = h.scope.copy(tab = ActivityTab.Funds)
        val entry = HistoryEntry(h.source.value, testSig(7), 1_470_039L, 1_800_000_000_000L, null)
        val detail = HistoryDetail(entry, 5000.toBigInteger(), listOf(entry.address), emptyList(),
            listOf(HistoryChange(entry.address, "SOL", 9, "9007199254740993".toBigInteger(), 1.toBigInteger())), false)
        val line = ActivityLine(scope.squadron, "Transaction", EntryKind.Transaction, EntryStatus.Finalized,
            entry.at, 0, null, entry = entry).withDetail(scope, detail)
        val rows = ActivityFilters("Private").apply(listOf(line), contacts, mapOf(line.key to "Private reconciliation"))
        for (format in LedgerFormat.entries) {
            val body = LedgerExport(scope, rows, format, "1 checked").asText()
            saveSyntheticReport("account.${format.extension}", body.toByteArray())
            assertFalse("Private" in body)
            for (key in listOf(entry.signature, entry.address, "1470039", "-9007199254740992", "5000")) assertTrue(key in body)
        }
    }

    @Test fun reportsRejectChangedSelectionsAndCancellationBeforeAnotherRowIsWritten() {
        val first = StringWriter()
        val ledger = LedgerExport(h.scope, rows, LedgerFormat.JSON, "2 checked", includeLabels = true, sameNames = { false })
        assertFails { ledger.write(first) }
        assertEquals("", first.toString())
        var active = 0
        val partial = StringWriter()
        val csv = LedgerExport(h.scope, rows, LedgerFormat.CSV, "2 checked", includeLabels = true)
        assertFails { csv.write(partial) { ++active <= 2 } }
        assertTrue("Private split" in partial.toString())
        assertFalse("＠Private note" in partial.toString())
    }
}
