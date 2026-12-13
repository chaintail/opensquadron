package com.opensquadron.app.data.live

import com.opensquadron.app.feature.proposals.batchBinding
import kotlin.test.*
import opensquadron.chaincore.model.DecodedActionUnknown
import org.junit.Test

class BatchLookupTest {
    @Test fun checkedLookupPreservesProgramAndEveryOrderedAccountRoleWithoutInventingAnAction() {
        val f = BatchFixture()
        f.withLookup()
        val binding = f.review().batchBinding()
        f.calls.clear()
        val first = f.page(binding)
        val item = first.items[1]
        assertEquals(2L, item.ordinal)
        assertEquals(f.lookup, item.tableAddresses.single().value)
        val ix = item.instructions.single()
        assertEquals(f.tableAddresses[3], ix.programId.value)
        assertEquals(listOf("2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            f.tableAddresses[4], f.tableAddresses[2], f.tableAddresses[1]), ix.keys.map { it.pubkey.value })
        assertEquals(listOf(true, false, false, false), ix.keys.map { it.isSigner })
        assertEquals(listOf(true, true, false, true), ix.keys.map { it.isWritable })
        assertIs<DecodedActionUnknown>(item.actions.single())
        assertEquals(1, first.read.accounts.count { it.address.value == f.lookup })
        assertEquals(4, f.calls.size)
        assertTrue(f.calls.all { it.keys.take(8) == f.calls.first().keys && it.keys.size <= 10 })
        assertTrue(f.calls.takeLast(2).all { it.keys.last() == f.lookup })
    }

    @Test fun shortTableWrongOwnerMissingDeactivatedOrFutureRowsCannotSupplyInstructions() {
        val f = BatchFixture()
        f.withLookup()
        val binding = f.review().batchBinding()
        val table = f.records.getValue(f.lookup)
        f.records.remove(f.lookup)
        val unavailable = BatchRead.Problem(BatchProblem.Lookup, 2)
        assertEquals(unavailable, f.reader.loadBatchPage(binding, 1))
        for (bad in listOf(table.copy(executable = true), table.copy(owner = f.ms),
            table.copy(bytes = table.bytes.copyOf(table.bytes.size - 32)),
            table.copy(bytes = table.bytes.copyOf(12)),
            table.edited { it.putLong(4, 3900L) }, table.edited { it.putLong(12, 4001L) })) {
            f.records[f.lookup] = bad
            assertEquals(unavailable, f.reader.loadBatchPage(binding, 1))
        }
    }

    @Test fun oneRpcAtTheExtensionSlotIsTooEarlyEvenWhenTheFirstHostAlreadyAdvanced() {
        val f = BatchFixture()
        f.withLookup(extended = 4000L)
        val binding = f.review().batchBinding()
        f.calls.clear()
        f.slot = { if (f.lookup in it.keys && it.host == f.pair.primary) 4001L else 4000L }
        assertIs<BatchRead.Problem>(f.reader.loadBatchPage(binding, 1))
        assertEquals(listOf(f.pair.primary, f.pair.secondary), f.calls.filter { it.floor == 4001L }.map { it.host })
        f.slot = { if (f.lookup in it.keys) 4001L else 4000L }
        assertEquals(f.lookup, f.page(binding).items[1].tableAddresses.single().value)
    }

    @Test fun changedSiblingParentOrLookupBytesOnBothProvidersDiscardTheEntireGroup() {
        val f = BatchFixture()
        f.withLookup(extended = 4000L)
        val binding = f.review().batchBinding()
        f.slot = { if (f.lookup in it.keys) 4001L else 4000L }
        for (target in listOf(f.child(1), f.child(5), f.ms, f.proposal, f.tx, f.lookup)) {
            f.record = { read, key, row ->
                if (read.floor == 4001L && key == target) row.edited {
                    val offset = it.limit() - 1
                    it.put(offset, (it.get(offset).toInt() xor 1).toByte())
                } else row
            }
            assertEquals(BatchRead.Problem(BatchProblem.Changed), f.reader.loadBatchPage(binding, 1))
        }
    }

    @Test fun evenUnchangedBytesWithAChangedOwnerOrDisappearingSiblingStopTableResolution() {
        val f = BatchFixture()
        f.withLookup()
        val binding = f.review().batchBinding()
        val target = f.child(3)
        for (replacement in listOf(null, f.records.getValue(target).copy(owner = f.ms))) {
            f.record = { read, key, row -> if (f.lookup in read.keys && key == target) replacement else row }
            assertEquals(BatchRead.Problem(BatchProblem.Changed), f.reader.loadBatchPage(binding, 1))
        }
        f.record = { read, key, row ->
            if (read.host == f.pair.secondary && key == f.lookup) row.edited { it.put(70, (it.get(70).toInt() xor 1).toByte()) } else row
        }
        assertEquals(BatchRead.Problem(BatchProblem.Disagreement), f.reader.loadBatchPage(binding, 1))
    }
}
