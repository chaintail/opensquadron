package com.opensquadron.app.panel.why

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.agents.LocalAgentDesk
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.DetailPanel
import com.opensquadron.app.ui.kit.OsButton
import opensquadron.chaincore.model.DetailPanelInput

object WhyPanel : DetailPanel<DetailPanelInput> {
    override val id = "why"

    @Composable
    override fun Content(input: DetailPanelInput) {
        val desk = LocalAgentDesk.current ?: return
        val focus = desk.focus ?: return
        if (!desk.matchesCreator || desk.scope.squad != input.proposal.multisig ||
            focus.creator != input.proposal.creator || focus.index != input.proposal.index) return
        Panel(Modifier.testTag("agent-why")) {
            Heading("Why was this proposed?")
            Note("Compare the agent’s run with the signed creation and the instructions on both RPCs.")
            OsButton("Check agent history", { desk.showing = true }, wide = true)
        }
    }
}
