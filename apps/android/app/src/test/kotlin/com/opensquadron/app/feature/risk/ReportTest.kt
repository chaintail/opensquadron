package com.opensquadron.app.feature.risk

import com.opensquadron.app.feature.positions.freshProjection
import java.math.BigDecimal
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.ExposureLine
import opensquadron.chaincore.model.RiskReport
import opensquadron.chaincore.model.RiskReportConcentrationItem
import opensquadron.chaincore.model.StressRow
import org.junit.Test

internal val reportInput = RiskReport(Exact("1000"), Exact("250"),
    exposure = listOf(ExposureLine("SOL", Exact("700"), Exact("-300"), Exact("400"), Exact("1000"), Exact("40"))),
    concentration = listOf(RiskReportConcentrationItem("SOL", Exact("40"))), leverage = Exact("1"),
    marginUsePct = Exact("5"), heldAtVenuesUsd = Exact("50"),
    stress = listOf(StressRow("Market down 20%", mapOf("SOL" to Exact("-20")), Exact("920"), Exact("-80"), Exact("-8"))),
    observedAt = 90_000)

class ReportTest {
    @Test fun serverStressAndSignedExposureRemainExact() {
        val model = validateRisk(reportInput, 100_000)
        assertEquals("920", model.stress.single().navUsd.value)
        assertEquals("-300", model.exposure.single().perpUsd.value)
        assertEquals("-80", model.stress.single().changeUsd.value)
        assertNull(model.monthlySpendUsd)
        assertNull(model.runwayMonths)
    }

    @Test fun inconsistentStressExposureAndFutureObservationsAreRejected() {
        val report = reportInput
        val row = report.exposure.single()
        val stress = report.stress.single()
        for (bad in listOf(report.copy(exposure = listOf(row.copy(grossUsd = Exact("700")))),
            report.copy(exposure = listOf(row.copy(netUsd = Exact("1000")))),
            report.copy(stress = listOf(stress.copy(changePct = Exact("8")))),
            report.copy(stress = listOf(stress.copy(navUsd = Exact("1080")))),
            report.copy(observedAt = 100_001), report.copy(observedAt = 0))) {
            assertFails { validateRisk(bad, 100_000) }
        }
        assertTrue(freshProjection(100_000, 159_999))
        assertFalse(freshProjection(100_000, 160_000))
        assertFalse(freshProjection(100_000, 99_999))
    }

    @Test fun runwayUsesLiquidReservesOnlyWithConservativeExactRounding() {
        val reserves = BigDecimal("250")
        val result = runway(reserves, monthlyAmount("75.000001"))
        assertEquals("3.33 months", result)
        assertEquals("1 month", runway(reserves, monthlyAmount("250")))
        assertNull(runway(reserves, monthlyAmount("0")))
        assertNull(runway(reserves, monthlyAmount("")))
        assertEquals("<0.01 months", runway(BigDecimal("0.000001"), monthlyAmount("1")))
        assertEquals("9007199254740993 months", runway(BigDecimal("9007199254740993"), monthlyAmount("1")))
        for (bad in listOf("-1", "1.0000001", "1e6", "001", "+1", "1,000")) assertNull(monthlyAmount(bad))
    }
}
