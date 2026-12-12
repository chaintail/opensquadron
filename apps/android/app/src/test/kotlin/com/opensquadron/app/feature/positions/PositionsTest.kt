package com.opensquadron.app.feature.positions

import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.squadrons.member
import com.opensquadron.app.feature.squadrons.multisig
import com.opensquadron.app.ui.kit.GaugeTone
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.SettlementPending
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.VenueId
import org.junit.Test

internal val positionInput = PerpPosition(VenueId.V_jupiter, "SOL", Side.V_long, member,
    vaultAddress(multisig, 1), Exact("2.135"), Exact("200"), Exact("100"), Exact("108"),
    Exact("40"), Exact("16"), Exact("81"), Exact("4"), Exact("1.35"),
    accruedFeesUsd = Exact("3"), closeFeeUsd = Exact("1"), equityUsd = Exact("53"))

class PositionsTest {
    private fun view(vararg positions: PerpPosition) = projectPositions(multisig, positions.toList()).single()

    @Test fun dollarAmountsAreDistinctFromBaseHealthAndFutureClosingCosts() {
        val view = view(positionInput)
        assertEquals("53", view.equity?.plain())
        assertEquals("16", view.pnl?.plain())
        assertEquals("200", view.gross?.plain())
        assertEquals("3.77", view.leverage?.plain())
        val row = view.rows.single()
        assertEquals("2.135", row.position.sizeBase.value)
        assertEquals("135", row.coverage?.plain())
        assertEquals(1, row.vault)
        assertEquals(GaugeTone.Review, row.tone)
    }

    @Test fun sharedAccountEquityIsCountedOnceIncludingLosses() {
        val first = positionInput.copy(venue = VenueId.V_phoenix, equityUsd = Exact("-3.5"))
        val second = first.copy(symbol = "BTC", notionalUsd = Exact("300"), unrealizedPnlUsd = Exact("-60"))
        val group = view(first, second)
        assertEquals("-3.5", group.equity?.plain())
        assertEquals("-44", group.pnl?.plain())
        assertEquals("500", group.gross?.plain())
        assertNull(group.leverage)
        assertFails { view(first, second.copy(equityUsd = Exact("25"))) }
    }

    @Test fun coverageThresholdsUseTheMaintenanceRatioBeforeRounding() {
        for ((ratio, tone) in listOf("1.5" to GaugeTone.Pass, "1.499" to GaugeTone.Review,
            "1.2" to GaugeTone.Review, "1.1999" to GaugeTone.Stop, "0.8" to GaugeTone.Stop)) {
            assertEquals(tone, view(positionInput.copy(health = Exact(ratio))).rows.single().tone)
        }
        assertNull(view(positionInput.copy(venue = VenueId.V_percolator)).rows.single().coverage)
    }

    @Test fun unpricedAndUnsettledRowsDoNotImplyZeroEquity() {
        val pending = positionInput.copy(pending = SettlementPending(request = member, expiresAt = 200_000))
        assertFalse(view(pending).rows.single().settled)
        assertNull(view(pending).gross)
        assertNull(view(pending).equity)
        assertNull(view(positionInput.copy(equityUsd = null, accruedFeesUsd = null)).equity)
        assertEquals("53", view(positionInput.copy(equityUsd = null)).equity?.plain())
        assertTrue(projectPositions(multisig, emptyList()).isEmpty())
    }

    @Test fun rejectForeignOwnersInvalidMarketNamesAndDuplicatedRows() {
        assertFails { view(positionInput.copy(owner = member)) }
        assertFails { view(positionInput, positionInput) }
        assertFails { view(positionInput.copy(symbol = "\u202eSOL")) }
        assertFails { view(positionInput.copy(notionalUsd = Exact("-1"))) }
    }
}
