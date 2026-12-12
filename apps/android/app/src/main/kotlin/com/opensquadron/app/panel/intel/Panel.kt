package com.opensquadron.app.panel.intel

import androidx.compose.runtime.Composable
import com.opensquadron.app.feature.intel.IntelSummary
import com.opensquadron.app.feature.intel.LocalIntel
import com.opensquadron.app.shell.DetailPanel
import opensquadron.chaincore.model.DetailPanelInput

object IntelPanel : DetailPanel<DetailPanelInput> {
    override val id = "intel"

    @Composable
    override fun Content(input: DetailPanelInput) {
        val presentation = LocalIntel.current ?: return
        if (input.findings != presentation.controller.checks.rows) return
        IntelSummary(presentation.controller, presentation.now)
    }
}
