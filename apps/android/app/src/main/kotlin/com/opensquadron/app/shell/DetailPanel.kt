package com.opensquadron.app.shell

import androidx.compose.runtime.Composable
import com.opensquadron.app.shell.generated.ShellRegistry

/**
 * One detail panel on S10. Every `panel/<id>/Panel.kt` declares one top-level object implementing
 * this, in package `com.opensquadron.app.panel.<id>`, where `<id>` is a `DetailPanelId` of packages/contracts.
 * [I] is the contracts' `DetailPanelInput` model; every panel takes the same input type.
 */
interface DetailPanel<I> {
    /** The `DetailPanelId`, equal to the folder name. */
    val id: String

    /** Draws the panel, or nothing when the input carries no data for it. */
    @Composable
    fun Content(input: I)
}

/** The panels in this build, in `DetailPanelId` order. */
@Suppress("UNCHECKED_CAST")
fun <I> detailPanels(): List<DetailPanel<I>> = ShellRegistry.panels as List<DetailPanel<I>>
