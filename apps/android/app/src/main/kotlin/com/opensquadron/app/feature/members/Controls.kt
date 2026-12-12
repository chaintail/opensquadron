package com.opensquadron.app.feature.members

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton

@Composable
internal fun PolicyCheck(
    label: String, checked: Boolean, tag: String, detail: String? = null, enabled: Boolean = true,
    change: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = OsSpacing.touchTarget).testTag(tag)
            .toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm),
    ) {
        Checkbox(checked, onCheckedChange = null, enabled = enabled)
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyLarge)
            detail?.let { Note(it) }
        }
    }
}

@Composable
internal fun PolicyField(
    label: String, value: String, tag: String, numeric: Boolean = false, decimal: Boolean = false,
    lines: Int = 1, change: (String) -> Unit,
) {
    OutlinedTextField(
        value, change, Modifier.fillMaxWidth().testTag(tag),
        label = { Text(label) }, singleLine = lines == 1, maxLines = lines,
        keyboardOptions = KeyboardOptions(keyboardType = when {
            decimal -> KeyboardType.Decimal
            numeric -> KeyboardType.Number
            else -> KeyboardType.Text
        }),
    )
}

@Composable
internal fun PermissionEditor(
    mask: Int, automated: Boolean, tag: String, onMask: (Int) -> Unit, onAutomation: (Boolean) -> Unit,
) {
    PolicyCheck("Automated proposer", automated, "$tag-automated", "Can propose only. People approve and execute.") {
        onAutomation(it)
    }
    if (!automated) {
        for ((bit, label) in listOf(1 to "Propose", 2 to "Vote", 4 to "Execute")) {
            PolicyCheck(label, mask and bit != 0, "$tag-$bit") { selected ->
                onMask(if (selected) mask or bit else mask and bit.inv())
            }
        }
        if (mask == 0) Message("Choose at least one permission.")
    } else Note("Propose only")
}

@Composable
internal fun TimeLockField(value: String, tag: String, change: (String) -> Unit) {
    PolicyField("Delay in seconds", value, tag, numeric = true, change = change)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
        for ((seconds, label) in listOf("0" to "None", "3600" to "1 h", "86400" to "1 day")) {
            OsButton(label, { change(seconds) }, Modifier.weight(1f),
                tone = if (seconds == value) ButtonTone.Primary else ButtonTone.Secondary, small = true)
        }
    }
    val delay = runCatching { parseDelay(value) }.getOrNull()
    when (delay) {
        0L -> Message("With no delay, execution is possible as soon as the threshold is met.")
        null -> Note("Use whole seconds up to 90 days.")
        else -> Note("Members wait ${durationLabel(delay)} after approval before execution.")
    }
}

@Composable
internal fun AddressReadback(value: String, requireSigner: Boolean = true) {
    val address = if (requireSigner) parseSigner(value) else com.opensquadron.app.feature.send.parseRecipient(value)
    if (address != null) KeyText(address.value, full = true)
    else if (value.isNotBlank()) Note(if (requireSigner) "Enter a signing wallet address." else "Enter a Solana address.")
}
