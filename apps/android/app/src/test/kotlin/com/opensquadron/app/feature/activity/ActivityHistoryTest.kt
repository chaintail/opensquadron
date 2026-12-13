package com.opensquadron.app.feature.activity

import com.opensquadron.app.feature.members.USD_COIN
import kotlin.test.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.Test

class ActivityHistoryTest {
    private val h = ActivityHarness()
    private val squadron = h.scope.copy(tab = ActivityTab.Squadron)
    private val one = JsonArray(listOf(signatureRow(1)))
    private val row = parseHistory(h.f.id, null, one, one).entries.single()

    @Test fun agreementExcludesUnsharedSignaturesAndConflictingErrorStatus() {
        val a = JsonArray(listOf(signatureRow(1), signatureRow(2), signatureRow(3)))
        val b = JsonArray(listOf(signatureRow(1), signatureRow(2, error = JsonPrimitive("AccountInUse")), signatureRow(4)))
        val page = parseHistory(h.f.id, null, a, b)
        assertTrue(page.partial)
        assertEquals(listOf(row), page.entries)
        assertNull(page.next)
        assertFailsWith<HistoryMismatch> { parseHistory(h.f.id, null, a, JsonArray(emptyList())) }
        val noTime = JsonArray(listOf(signatureRow(1, time = null)))
        assertNull(parseHistory(h.f.id, null, noTime, noTime).entries.single().at)
    }

    @Test fun malformedHistoriesAndStalledCursorsAreRejected() {
        val original = signatureRow(1)
        for (bad in listOf(
            original.with("signature", JsonPrimitive(h.f.id)),
            original.with("confirmationStatus", JsonPrimitive("confirmed")),
            original.with("slot", JsonPrimitive("8999")),
            original.with("blockTime", JsonPrimitive(Long.MAX_VALUE)),
            original.with("err", JsonPrimitive(false)),
            JsonObject(original - "err"),
        )) {
            val payload = JsonArray(listOf(bad))
            assertFails { parseHistory(h.f.id, null, payload, payload) }
        }
        for (bad in listOf(
            JsonArray(List(21) { signatureRow(it) }),
            JsonArray(listOf(original, original)), JsonArray(listOf(original, signatureRow(0))),
        )) assertFails { parseHistory(h.f.id, null, bad, bad) }
        assertFails { parseHistory(h.f.id, row.signature, one, one) }
    }

    @Test fun accountPagingChecksBeforeOnBothProvidersAndDoesNotReplayRows() = runBlocking<Unit> {
        h.account = { _, method, params ->
            assertEquals("getSignaturesForAddress", method)
            assertEquals(JsonPrimitive(h.f.id), params[0])
            val opts = params[1].jsonObject
            assertEquals(JsonPrimitive("finalized"), opts["commitment"])
            assertEquals(JsonPrimitive(20), opts["limit"])
            if ("before" in opts) {
                assertEquals(JsonPrimitive(testSig(20)), opts["before"])
                JsonArray(listOf(signatureRow(21)))
            } else JsonArray((1..20).map { signatureRow(it) })
        }
        val first = h.device.load(ActivityWindow(squadron))
        assertEquals(20, first.rows.size)
        assertTrue(first.more)
        val second = h.device.load(first)
        assertEquals(21, second.rows.size)
        assertFalse(second.more)
        val target = assertNotNull(first.address)
        assertFails { first.append(target, HistoryPage(listOf(row), false, null)) }
        assertFails { first.append(target.copy(key = h.f.other), HistoryPage(emptyList(), false, null)) }
        assertEquals(4, h.calls.count { it.first == "getGenesisHash" })
    }

    @Test fun tokenFundsUseCanonicalAssociatedAccountAndPairVerifiedExactRawAmounts() = runBlocking<Unit> {
        h.f.addMint()
        val funds = h.scope.copy(tab = ActivityTab.Funds, vault = 9, mint = USD_COIN)
        val vault = SquadsPda.vault(h.f.id, 9).pubkey
        val target = TransferAsset.Token(USD_COIN, 6, Programs.TOKEN, false).associatedAddress(vault)
        h.account = { _, method, params ->
            when (method) {
                "getSignaturesForAddress" -> {
                    assertEquals(JsonPrimitive(target), params.first())
                    one
                }
                "getTransaction" -> {
                    assertEquals(JsonPrimitive(row.signature), params.first())
                    assertEquals(JsonPrimitive(1), params.last().jsonObject["maxSupportedTransactionVersion"])
                    assertEquals(JsonPrimitive("json"), params.last().jsonObject["encoding"])
                    h.tx(target)
                }
                else -> error(method)
            }
        }
        val page = h.device.load(ActivityWindow(funds))
        val original = page.rows.single()
        val detail = h.device.detail(page, assertNotNull(original.entry))
        val line = original.withDetail(funds, detail)
        assertEquals("Vault debit", line.title)
        assertEquals("-18437736874454.810622 USDC", line.token)
        assertNull(line.recipient)
        assertEquals(4, h.calls.count { it.first == "getGenesisHash" })
        assertEquals(0, h.f.broadcasts)
        h.f.addMint(decimals = 5)
        assertFails { h.device.load(ActivityWindow(funds)) }
    }

    @Test fun nativeFundsRequireTheActualVaultAndKeepAnUnsuccessfulStatusVisible() = runBlocking<Unit> {
        val funds = h.scope.copy(tab = ActivityTab.Funds)
        h.account = { _, _, params ->
            assertEquals(JsonPrimitive(h.f.vault), params.first())
            JsonArray(listOf(signatureRow(1, error = JsonPrimitive("AccountInUse"))))
        }
        val page = h.device.load(ActivityWindow(funds))
        assertEquals(EntryStatus.Failed, page.rows.single().status)
        assertEquals(h.f.vault, page.address?.key)
        assertNull(page.rows.single().amount)
        h.genesis = "testnet"
        assertFails { h.device.load(ActivityWindow(funds)) }
    }

    @Test fun detailRejectsDifferentTransactionsDifferentFeesMismatchedSignaturesAndOmittedAccount() {
        val ok = h.tx()
        val detail = verifiedDetail(row, ok, ok)
        assertEquals(listOf("Approve"), detail.operations)
        assertEquals(5000.toBigInteger(), detail.fee)
        assertEquals("-18437736874.454810622", detail.changes[1].net.exact)
        assertFailsWith<HistoryUnavailable> { verifiedDetail(row, JsonNull, ok) }
        assertFailsWith<HistoryMismatch> { verifiedDetail(row, ok, h.tx(fee = 8000)) }
        assertFailsWith<HistoryMismatch> { verifiedDetail(row, ok, h.tx(h.f.other)) }
        val message = ok.getValue("transaction").jsonObject.getValue("message").jsonObject
        val badSig = ok.with("transaction", ok.getValue("transaction").jsonObject
            .with("signatures", JsonArray(listOf(JsonPrimitive(testSig(4))))))
        val badIndex = ok.with("transaction", ok.getValue("transaction").jsonObject.with("message",
            message.with("instructions", JsonArray(listOf(message.getValue("instructions").jsonArray[0].jsonObject
                .with("programIdIndex", JsonPrimitive(5)))))))
        for (bad in listOf(
            h.tx(h.f.other), h.tx(error = JsonPrimitive("AccountInUse")), h.tx(slot = row.slot - 1), badSig, badIndex,
            h.tx(before = "18446744073709551616"), h.tx(after = "-5"), h.tx(fee = -1), ok.with("version", JsonPrimitive(1)),
        )) assertFails { verifiedDetail(row, bad, bad) }
    }

    @Test fun versionedAccountTablesMustBeBoundBeforeRenderingAnyBalances() {
        val ok = h.tx()
        val message = ok.getValue("transaction").jsonObject.getValue("message").jsonObject
        val table = buildJsonObject {
            put("accountKey", h.f.other)
            put("writableIndexes", JsonArray(emptyList()))
            put("readonlyIndexes", JsonArray(listOf(JsonPrimitive(3))))
        }
        val tx = ok.with("transaction", ok.getValue("transaction").jsonObject.with("message", message
            .with("accountKeys", JsonArray(message.getValue("accountKeys").jsonArray.take(2)))
            .with("addressTableLookups", JsonArray(listOf(table)))))
        assertFails { verifiedDetail(row, tx, tx) }
        val resolved = tx.with("meta", tx.getValue("meta").jsonObject.with("loadedAddresses", buildJsonObject {
            put("writable", JsonArray(emptyList()))
            put("readonly", JsonArray(listOf(JsonPrimitive(SquadsPda.PROGRAM_ID))))
        }))
        assertEquals(listOf("Approve"), verifiedDetail(row, resolved, resolved).operations)
    }

    @Test fun missingTokenArraysNeverProduceAnInventedTransfer() {
        val ok = h.tx()
        val meta = ok.getValue("meta").jsonObject
        val bad = ok.with("meta", JsonObject(meta - "preTokenBalances"))
        val detail = verifiedDetail(row, bad, bad)
        assertFalse(detail.tokenBalances)
        assertFalse(detail.changes.any { it.mint == USD_COIN })
        val repeated = meta.getValue("postTokenBalances").jsonArray.single()
        val duplicate = ok.with("meta", meta.with("postTokenBalances", JsonArray(listOf(repeated, repeated))))
        assertFails { verifiedDetail(row, duplicate, duplicate) }
    }
}
