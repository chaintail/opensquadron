package com.opensquadron.app.feature.dapps

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.OsButton

@Composable
internal fun NativeResults(
    recent: RecentResult?,
    saved: SavedResult?,
    unavailable: Boolean,
    check: (ResultChoice) -> Unit,
    hide: (ResultChoice) -> Unit,
    history: () -> Unit,
) {
    if (unavailable) {
        Message("Couldn’t verify this result. Check Proposals before trying again.")
        OsButton("View proposals", history, Modifier.testTag("apps-check-history"), wide = true)
        return
    }
    if (recent != null) {
        val matched = saved?.takeIf { !recent.confirmed && it.result == recent.result }
        val choice = ResultChoice(recent, matched)
        ResultPanel(choice, { check(choice) }, { hide(choice) })
    }
    if (saved != null && saved.result != recent?.result) {
        val choice = ResultChoice(null, saved)
        ResultPanel(choice, { check(choice) }, { hide(choice) })
    }
}

@Composable
private fun ResultPanel(
    choice: ResultChoice,
    check: () -> Unit,
    hide: () -> Unit,
) {
    val website = choice.recent != null
    val tag = if (website) "apps-recent" else "apps-saved"
    val kind = if (choice.result.swap) "Swap" else "Payment"
    val destination = if (choice.result.swap) "Swap" else "Send"
    Panel(Modifier.testTag(tag)) {
        Heading(when {
            choice.confirmed -> "$kind proposal #${choice.result.proof.index}"
            website -> "$kind confirmation pending"
            else -> "Saved ${kind.lowercase()} request"
        })
        Note(when {
            choice.confirmed -> "The site may show an error even though your proposal was created. Creating it didn’t move funds. Check its status before trying again."
            website -> "The site may show an error. Check $destination before trying again."
            else -> "Confirmation is unknown. Check $destination before trying again."
        })
        OsButton(if (choice.confirmed) "View proposal" else "Check $destination", check,
            Modifier.testTag("$tag-check"), wide = true)
        TextButton(onClick = hide, modifier = Modifier.testTag("$tag-hide")) { Text("Hide") }
    }
}
