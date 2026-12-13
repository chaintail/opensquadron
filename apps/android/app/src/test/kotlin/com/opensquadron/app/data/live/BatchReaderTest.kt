package com.opensquadron.app.data.live

import com.opensquadron.app.feature.proposals.*
import kotlin.test.*
import opensquadron.chaincore.model.*
import org.junit.Test

class BatchReaderTest {
    @Test fun pairedPartialRunKeepsEveryRepeatedAmountAndTheExactSecondGroup() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        assertTrue(f.calls.none { f.child(1) in it.keys })
        assertTrue(binding.proposal.actions.isEmpty())
        assertEquals("9007199254740993", binding.proposal.index.value)
        assertEquals(2, binding.voters.size)
        assertEquals(binding.voters, binding.proposal.approved)
        f.calls.clear()
        val first = f.page(binding)
        assertEquals(7L, first.size)
        assertEquals(3L, first.executed)
        assertEquals(4L, first.nextInOrder)
        assertEquals((1L..5L).toList(), first.items.map { it.ordinal })
        assertEquals("3deJA2VJCU4hHDezk55n76Gy7sVxRHCawHEpuKCbmXSx", first.items.first().address.value)
        assertEquals(listOf(f.pair.primary, f.pair.secondary), f.calls.map { it.host })
        assertTrue(f.calls.all { it.keys.size == 8 && f.child(6) !in it.keys && it.floor == 4000L })
        val second = f.page(binding, 6)
        assertEquals(listOf(6L, 7L), second.items.map { it.ordinal })
        assertEquals(5, second.read.accounts.size)
        assertTrue(f.calls.all { it.keys.take(3) == listOf(f.ms, f.proposal, f.tx) && it.keys.size <= 10 })
        for (item in first.items + second.items) {
            assertEquals(f.child(item.ordinal), item.address.value)
            val action = assertIs<DecodedActionTransfer>(item.actions.single())
            assertEquals(Exact("9007199.254740993"), action.amount)
            assertEquals("Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A", action.to.value)
            val ix = item.instructions.single()
            assertEquals(listOf(true, false), ix.keys.map { it.isSigner })
            assertTrue(ix.keys.all { it.isWritable })
        }
        assertTrue(f.methods.all { it.second == "getGenesisHash" || it.second == "getMultipleAccounts" })
    }

    @Test fun emptyDraftAndCompleteAndCancelledRunsHaveNoRemainingExecution() {
        for ((status, size, ran) in listOf(Triple("draft", 0L, 0L), Triple("executed", 5L, 5L),
            Triple("cancelled", 5L, 3L), Triple("rejected", 1L, 0L))) {
            val f = BatchFixture(size, ran, status)
            val data = f.page(f.review().batchBinding())
            assertEquals(size, data.size)
            assertEquals(ran, data.executed)
            assertNull(data.nextInOrder)
            assertEquals(ran.toInt(), data.items.count { data.itemState(it.ordinal) == "Executed" })
            if (status == "cancelled") assertEquals("Stopped by cancellation", data.itemState(4))
            if (status == "draft") {
                assertTrue(data.items.isEmpty())
                f.records[f.proposal] = f.records.getValue(f.proposal).edited { it.putLong(49, -1L) }
                assertIs<DetailRead.Problem>(f.load())
            }
        }
    }

    @Test fun earlierSettingsDoNotEraseAnApprovedBatchOrMakeAnActiveOneExecutable() {
        for (status in listOf("active", "approved")) {
            val f = BatchFixture(4, 0, status)
            f.records[f.ms] = f.records.getValue(f.ms).edited {
                it.putLong(86, f.index.toLong())
                it.putInt(74, 600)
            }
            val binding = f.review().batchBinding()
            assertTrue(binding.proposal.stale)
            val page = f.page(binding)
            if (status == "approved") {
                assertEquals(1L, page.nextInOrder)
                assertEquals(binding.proposal.statusAt + 600_000L, binding.proposal.executableAt)
                assertTrue(binding.proposal.isOpen())
            } else {
                assertNull(page.nextInOrder)
                assertFalse(binding.proposal.isOpen())
            }
        }
    }

    @Test fun u32FinalPageAndInvalidOrdinalsNeverWrapOrLoadAnAdjacentPage() {
        val f = BatchFixture(MAX_BATCH_ITEM, MAX_BATCH_ITEM - 1)
        val binding = f.review().batchBinding()
        val first = batchFirst(MAX_BATCH_ITEM)
        for (i in first..MAX_BATCH_ITEM) f.add(i)
        val page = f.page(binding, first)
        assertEquals(MAX_BATCH_ITEM, page.items.last().ordinal)
        assertEquals(MAX_BATCH_ITEM, page.nextInOrder)
        assertEquals(5, page.items.size)
        for (bad in listOf(-1L, 0L, 2L, MAX_BATCH_ITEM + 1, Long.MAX_VALUE)) {
            assertEquals(BatchRead.Problem(BatchProblem.Outside), f.reader.loadBatchPage(binding, bad))
        }
        val short = BatchFixture()
        assertEquals(BatchRead.Problem(BatchProblem.Outside), short.reader.loadBatchPage(short.review().batchBinding(), 11))
    }

    @Test fun impossibleCountsDoNotYieldAnyPaymentOrTotals() {
        for ((status, size, ran) in listOf(Triple("approved", 4L, 5L), Triple("executed", 4L, 3L),
            Triple("approved", 4L, 4L), Triple("active", 4L, 1L), Triple("cancelled", 4L, 4L),
            Triple("draft", 4L, 1L), Triple("rejected", 4L, 1L))) {
            val f = BatchFixture(size, ran, status)
            assertEquals(BatchRead.Problem(BatchProblem.InvalidProgress), f.reader.loadBatchPage(f.review().batchBinding(), 1))
        }
    }

    @Test fun missingMiddleItemAndUndeclaredTailCannotBeSkipped() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        f.records.remove(f.child(3))
        assertEquals(BatchRead.Problem(BatchProblem.MissingItem, 3), f.reader.loadBatchPage(binding, 1))
        assertEquals(listOf(6L, 7L), f.page(binding, 6).items.map { it.ordinal })
        f.add(8)
        assertEquals(BatchRead.Problem(BatchProblem.Changed), f.reader.loadBatchPage(binding, 6))
    }

    @Test fun wrongOwnerExecutableTruncationAndForgedChildOrEphemeralBumpsHideTheWholeGroup() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        val key = f.child(4)
        val base = f.records.getValue(key)
        for (bad in listOf(base.copy(owner = f.ms), base.copy(executable = true),
            base.copy(bytes = base.bytes.copyOf(base.bytes.size - 1)),
            base.edited { it.put(8, (it.get(8).toInt() xor 1).toByte()) },
            base.edited { it.put(13, (it.get(13).toInt() xor 1).toByte()) },
            base.edited { it.put(14, 127.toByte()) },
            f.records.getValue(f.proposal))) {
            f.records[key] = bad
            assertEquals(BatchRead.Problem(BatchProblem.InvalidItem, 4), f.reader.loadBatchPage(binding, 1))
        }
        f.records[key] = base.copy(bytes = ByteArray(68_000))
        assertEquals(BatchRead.Problem(BatchProblem.TooLarge, 4), f.reader.loadBatchPage(binding, 1))
    }

    @Test fun parentDescriptorAndDuplicateApprovalFailuresStopBeforeReadingChildren() {
        val f = BatchFixture()
        for ((key, index) in listOf(f.ms to 95, f.tx to 80, f.tx to 82, f.tx to 72, f.proposal to 57)) {
            val row = f.records.getValue(key)
            f.records[key] = row.edited { it.put(index, (it.get(index).toInt() xor 1).toByte()) }
            assertIs<DetailRead.Problem>(f.load())
            f.records[key] = row
        }
        val base = f.records.getValue(f.proposal)
        val duplicate = base.bytes.copyOf()
        duplicate.copyInto(duplicate, destinationOffset = 94, startIndex = 62, endIndex = 94)
        f.records[f.proposal] = base.copy(bytes = duplicate)
        assertIs<DetailRead.Problem>(f.load())
        assertTrue(f.calls.none { f.child(1) in it.keys })
    }

    @Test fun fabricatedDisplayFieldsAndRoleChangesFailEvenWithUnchangedParentHashes() {
        val f = BatchFixture()
        val b = f.review().batchBinding()
        val p = b.proposal
        val evidence = p.read
        val wrong = listOf(
            b.copy(proposal = p.copy(creator = Address(f.ms))),
            b.copy(proposal = p.copy(approved = p.approved.drop(1))),
            b.copy(proposal = p.copy(rejected = p.approved)),
            b.copy(proposal = p.copy(cancelled = p.approved)),
            b.copy(proposal = p.copy(threshold = 1)),
            b.copy(proposal = p.copy(stale = !p.stale)),
            b.copy(proposal = p.copy(vaultIndex = 1)),
            b.copy(proposal = p.copy(pdas = p.pdas.copy(transaction = Address(f.proposal)))),
            b.copy(proposal = p.copy(read = evidence.copy(accounts = evidence.accounts.drop(1)))),
            b.copy(proposal = p.copy(read = evidence.copy(match = false))),
            b.copy(voters = b.voters.drop(1)), b.copy(members = emptySet()),
            b.copy(executors = b.executors.reversed()), b.copy(timeLockSec = b.timeLockSec + 1),
        )
        for (candidate in wrong) {
            assertEquals(BatchRead.Problem(BatchProblem.Changed), f.reader.loadBatchPage(candidate, 1))
        }
    }

    @Test fun newMemberOrBallotOrProgressBetweenChecksInvalidatesEveryPage() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        for ((key, index) in listOf(f.ms to 74, f.proposal to 62, f.tx to 87)) {
            val before = f.records.getValue(key)
            f.records[key] = before.edited { it.put(index, (it.get(index).toInt() xor 1).toByte()) }
            assertEquals(BatchRead.Problem(BatchProblem.Changed), f.reader.loadBatchPage(binding, 6))
            f.records[key] = before
        }
        val swapped = binding.copy(proposal = binding.proposal.copy(
            read = binding.proposal.read.copy(endpoints = binding.proposal.read.endpoints.reversed())))
        assertEquals(BatchRead.Problem(BatchProblem.Disagreement), f.reader.loadBatchPage(swapped, 1))
    }

    @Test fun untrustedGenesisOrDisagreementOrUnavailableTransportNeverFallsBack() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        f.calls.clear()
        f.genesis = { if (it == f.pair.secondary) "other" else BatchFixture.MAINNET }
        assertEquals(BatchRead.Problem(BatchProblem.Network), f.reader.loadBatchPage(binding, 1))
        assertTrue(f.calls.isEmpty())
        f.genesis = { BatchFixture.MAINNET }
        val key = f.child(1)
        f.record = { req, address, row ->
            if (req.host == f.pair.secondary && address == key) null else row
        }
        assertEquals(BatchRead.Problem(BatchProblem.Disagreement), f.reader.loadBatchPage(binding, 1))
        f.calls.clear()
        f.record = { _, _, _ -> throw java.io.IOException("endpoint details must remain private") }
        val problem = assertIs<BatchRead.Problem>(f.reader.loadBatchPage(binding, 1))
        assertEquals(BatchProblem.Unavailable, problem.reason)
        assertFalse(problem.explanation().contains("private"))
        assertEquals(1, f.calls.size)
    }
}
