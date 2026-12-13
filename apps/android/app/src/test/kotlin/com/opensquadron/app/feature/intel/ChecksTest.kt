package com.opensquadron.app.feature.intel

import com.opensquadron.app.data.api.RepositoryResult
import com.opensquadron.app.feature.proposals.ProposalFixtures
import com.opensquadron.app.feature.proposals.ProposalReview
import com.opensquadron.app.feature.sign.SignFlowAction
import com.opensquadron.app.feature.sign.SignRules
import java.nio.file.Path
import kotlin.test.*
import opensquadron.chaincore.model.*
import org.junit.Test

internal object CheckFixtures {
    private val root = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")), "packages/contracts/fixtures/core")
    val rows = ContractJson.decode<List<Finding>>("Finding[]", root.resolve("findings.json").toFile().readText())
    val price = rows.first { it.code == RiskCode.V_PRICE_TOLERANCE_EXCEEDED }
    val now = price.sources.first().observedAt
    val view = ProposalFixtures.rows[5]
    val review = ProposalReview(ProposalFixtures.snapshot(view), emptyList(), view.simulation)
    val passRows = listOf(
        "recipient.novelty", "program.unknown", "authority.change", "treasury.share", "payment.duplicate",
        "data.stale", "simulation.verdict", "agent.configProposal", "endpoint.mismatch",
    ).map { id ->
        val inputs = if (id == "endpoint.mismatch") mapOf(
            "match" to "true", "complete" to "true", "independentHosts" to "true",
            "accounts" to ContractJson.encodeToElement(view.read.accounts).toString(),
        ) else emptyMap()
        Finding(id, FindingVerdict.V_pass, "The observed data passed this check", inputs = inputs, sources = listOf(
            ReadingString("Squadron snapshot", Source.V_chain, now - 500, slot = 34, stale = false),
        ))
    }
    val pass = Checks(passRows, receivedAt = now)
    val stop = Checks(passRows + price, receivedAt = now)
    val reviewRows = Checks(passRows + rows.first(), receivedAt = now)
}

class ChecksTest {
    private val f = CheckFixtures

    @Test fun clockAndSourceAgeCanOnlyDowngradeAClearResult() {
        assertEquals(Verdict.Pass, f.pass.assess(f.now).verdict)
        assertEquals(Verdict.Review, f.pass.assess(f.now + 120_000).verdict)
        assertEquals(Verdict.Review, f.pass.assess(f.now - 1).verdict)
        assertEquals(Verdict.Review, f.reviewRows.assess(f.now).verdict)
        val source = f.price.sources.first()
        assertFalse(source.isOldAt(f.now))
        assertTrue(source.isOldAt(f.now + 61_000L))
        assertTrue(source.copy(stale = true).isOldAt(f.now))
        assertTrue(source.copy(sourceAt = f.now + 1).isOldAt(f.now))
    }

    @Test fun offFailureMissingCoverageAndEmptyRowsNeverSayPass() {
        assertNull(Checks.Off.assess(f.now).verdict)
        assertTrue(Checks.Off.assess(f.now).mayProceed(false))
        assertFalse(Checks(pending = true).assess(f.now).mayProceed(true))
        val empty = f.pass.update(f.view, RepositoryResult.Success(emptyList()), f.now)
        assertEquals(Verdict.Review, empty.assess(f.now).verdict)
        val partial = Checks(f.passRows.dropLast(1))
        assertEquals(Verdict.Review, partial.assess(f.now).verdict)
        val missing = f.passRows.first().copy(sources = emptyList())
        assertEquals(Verdict.Review, missing.verdictAt(f.now))
    }

    @Test fun changedPdaEvidenceOrProposalStatusBlocksEvenWithAcknowledgement() {
        fun conflict(rows: List<Finding>) {
            val state = Checks().update(f.view, RepositoryResult.Success(rows), f.now)
            assertTrue(state.mismatch)
            assertFalse(state.assess(f.now).mayProceed(true))
        }
        val endpoint = f.passRows.last()
        conflict(f.passRows.dropLast(1) + endpoint.copy(inputs = endpoint.inputs + ("accounts" to "[]")))
        val row = f.passRows.first()
        conflict(listOf(row.copy(sources = listOf(row.sources.first().copy(value = "proposal 999 is active")))))
        val lost = Checks().update(f.view, RepositoryResult.EndpointMismatch(f.view.read.copy(match = false)), f.now)
        assertFalse(lost.assess(f.now).mayProceed(true))
    }

    @Test fun consentIsLimitedToNumericFreshPriceWarnings() {
        val rating = f.stop.assess(f.now)
        assertEquals(Verdict.Stop, rating.verdict)
        assertFalse(rating.mayProceed(false))
        assertTrue(rating.mayProceed(true))
        assertFalse(f.stop.assess(f.now + 61_000).mayProceed(true))
        val live = f.price.copy(check = "market.swapMinimum", inputs = mapOf("underReferencePct" to "2", "tolerancePct" to "1"))
        assertTrue(Checks(listOf(live)).assess(f.now).mayProceed(true))
        for (warning in listOf(
            live.copy(inputs = mapOf("underReferencePct" to "NaN", "tolerancePct" to "1")),
            live.copy(code = RiskCode.V_PROVIDER_SPREAD_HIGH),
            live.copy(code = RiskCode.V_SIMULATION_CONTRADICTED),
            live.copy(code = RiskCode.V_UNKNOWN_PROGRAM),
            live.copy(code = RiskCode.V_ENDPOINT_MISMATCH),
            live.copy(inputs = live.inputs + ("acknowledgeable" to "false")),
        )) assertFalse(Checks(listOf(warning)).assess(f.now).mayProceed(true))
    }

    @Test fun rerunResetsConsentAndFailurePreservesWarning() {
        val gate = IntelController(f.stop)
        gate.acknowledge(true, f.now)
        assertTrue(gate.allowed(f.now))
        gate.refresh()
        assertFalse(gate.allowed(f.now))
        gate.finish(f.view, RepositoryResult.Unavailable("intel"), f.now)
        assertFalse(gate.allowed(f.now))
        assertEquals(Verdict.Stop, gate.checks.assess(f.now).verdict)
        gate.finish(f.view, RepositoryResult.Success(listOf(f.price.copy(verdict = FindingVerdict.V_review))), f.now)
        assertTrue(gate.checks.changes.any { "verdict changed" in it })
        assertEquals(Verdict.Review, gate.checks.assess(f.now).verdict)
    }

    @Test fun advisoryStopEscalatesTheWalletReviewAndKeepsRejectionPossible() {
        val review = f.review.copy(checks = f.stop)
        assertFalse(review.allows(SignFlowAction.Approve, f.now))
        assertTrue(review.allows(SignFlowAction.Reject, f.now))
        assertTrue(review.copy(readWarning = true).allows(SignFlowAction.Approve, f.now))
        assertTrue(SignRules.needsAcknowledgement(SignFlowAction.Approve, review.snapshot, review.projection))
        assertTrue(SignRules.isLongHold(SignFlowAction.Approve, true))
        assertFalse(SignRules.needsAcknowledgement(SignFlowAction.Reject, review.snapshot, review.projection))
        val contradiction = SimulationCheck(SimulationCheckScope.V_innerAsVault, SimulationCheckVerdict.V_contradicted, diffs = emptyList())
        val blocked = review.copy(simulation = contradiction, readWarning = true)
        assertFalse(blocked.allows(SignFlowAction.Approve, f.now))
        assertFalse(blocked.allows(SignFlowAction.Execute, f.now))
    }
}
