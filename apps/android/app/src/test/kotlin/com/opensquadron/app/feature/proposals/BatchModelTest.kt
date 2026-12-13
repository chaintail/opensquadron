package com.opensquadron.app.feature.proposals

import com.opensquadron.app.data.live.*
import kotlin.test.*
import org.junit.Test

class BatchModelTest {
    @Test fun exactOneBasedFindRejectsPrefixesFractionsSignsAndOverflow() {
        for (bad in listOf("", " ", " 1", "01", "+2", "-2", "0", "1.", "2e2", "1\n", "９", "4294967296", "10000000001")) {
            assertNull(batchNumber(bad))
        }
        assertEquals(1L, batchNumber("1"))
        assertEquals(MAX_BATCH_ITEM, batchNumber("4294967295"))
        assertNull(batchNumber("6", 5))
        assertEquals(listOf(1L, 1L, 6L, 6L, 11L, 4294967291L),
            listOf(1L, 5L, 6L, 10L, 11L, MAX_BATCH_ITEM).map(::batchFirst))
    }

    @Test fun changedVoteScopeMissingReceiptOldGroupOrTruncatedItemsCannotPopulateTheScreen() {
        val f = BatchFixture()
        val binding = f.review().batchBinding()
        val page = f.page(binding)
        val rows = page.read.accounts
        assertTrue(page.belongsTo(binding, 1))
        assertFalse(page.belongsTo(binding, 6))
        assertFalse(page.belongsTo(binding.copy(voters = emptyList()), 1))
        assertFalse(page.belongsTo(binding.copy(proposal = binding.proposal.copy(cancelled = binding.voters)), 1))
        val invalid = listOf(
            page.copy(first = 2), page.copy(size = 3), page.copy(executed = 7),
            page.copy(items = page.items.dropLast(1)),
            page.copy(items = page.items.reversed()),
            page.copy(items = page.items.dropLast(1) + page.items.first()),
            page.copy(read = page.read.copy(match = false)),
            page.copy(read = page.read.copy(accounts = rows.dropLast(1))),
            page.copy(read = page.read.copy(accounts = rows + rows.last())),
            page.copy(read = page.read.copy(accounts = rows.map { it.copy(slot = 1L) })),
            page.copy(read = page.read.copy(accounts = rows.map { it.copy(dataHash = "0".repeat(64)) })),
        )
        invalid.forEach { assertFalse(it.belongsTo(binding, 1)) }
    }
}
