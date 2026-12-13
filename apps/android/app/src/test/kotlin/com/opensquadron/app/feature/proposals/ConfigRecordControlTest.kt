package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.GRANT
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.REMOVE
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.THRESHOLD
import com.opensquadron.app.feature.sign.SignRules
import kotlin.test.*
import opensquadron.chaincore.model.DecodedActionConfig
import opensquadron.chaincore.model.ProposalStatus
import org.junit.Test

class ConfigRecordControlTest {
    private fun rendered(review: ProposalReview) =
        SignRules.toSummary(review.snapshot, projection = review.projection).actions.single().description.lines

    @Test fun existingGrantAndLaterRevocationCannotChangeWhatWasProposed() {
        val active = ConfigRecordFixture(actions = listOf(GRANT), hasLimit = true)
        val old = active.review()
        val later = ConfigRecordFixture(actions = listOf(GRANT), hasLimit = false).review()
        assertEquals(ProposalStatus.V_executed, old.proposal.status)
        assertEquals(2, old.proposal.approved.size)
        assertContentEquals(old.snapshot.payload, later.snapshot.payload)
        assertEquals(old.snapshot.configActions, later.snapshot.configActions)
        assertTrue(rendered(old).any { "2 spending limits" in it })
        assertTrue(rendered(later).any { "1 spending limit" in it })
        assertNotEquals(rendered(old), rendered(later))
        assertEquals(setOf(active.endpoints.primary, active.endpoints.secondary),
            active.calls.filter { it.second == "getProgramAccounts" }.map { it.first }.toSet())
    }

    @Test fun completedRemovalAndARealActiveRemovalNeedDifferentDescriptions() {
        val completed = ConfigRecordFixture(actions = listOf(REMOVE)).review()
        val pending = ConfigRecordFixture(status = "active", actions = listOf(REMOVE)).review()
        assertTrue(pending.proposal.isOpen())
        assertFalse(completed.proposal.isOpen())
        assertEquals(rendered(completed), rendered(pending))
        assertTrue(rendered(completed).any { "the action fails" in it })
        assertTrue(assertIs<DecodedActionConfig>(pending.proposal.actions.single()).after.contains("No change"))
    }

    @Test fun inactiveAndRejectedThresholdRequestsNeverEstablishTheHistoricVoterCount() {
        for (status in listOf("rejected", "cancelled", "approved", "active", "draft")) {
            val record = ConfigRecordFixture(status, listOf(THRESHOLD), stale = true).review()
            assertFalse(record.proposal.isOpen())
            assertTrue(rendered(record).any { "1 approval of 2 voters" in it })
        }
        val active = ConfigRecordFixture("active", listOf(THRESHOLD)).review()
        assertTrue(active.proposal.isOpen())
        assertTrue(rendered(active).any { "1 approval of 2 voters" in it })
    }
}
