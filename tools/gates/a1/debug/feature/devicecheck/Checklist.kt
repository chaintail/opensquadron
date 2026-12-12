package com.opensquadron.app.feature.devicecheck

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.NavRow
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.wallet.LocalReceipt
import com.opensquadron.app.wallet.TxVersion
import com.opensquadron.app.wallet.WalletCapabilities
import java.time.Instant
import opensquadron.chaincore.rpc.Base58

/** No check here starts or constructs a transaction. Historical references are observations only. */
internal enum class Check(val code: String, val title: String, val urls: Int, val instructions: String) {
    Approve("a", "Legacy approval", 1, "Use evidence of a completed approval encoded as a legacy transaction."),
    Execute("b", "Version 0 execution", 1, "Use an execution with no address lookup table."),
    Lookup("b2", "Execution with a lookup table", 1, "Use a version 0 execution that loaded addresses from a table."),
    Batch("c", "Two transactions in one session", 2,
        "This app keeps one transaction per session. Only record an existing authorized lab result with both signatures."),
    Partial("d", "Creation with a partial signature", 1,
        "Only record an existing creation that preserved the create key’s signature. This screen cannot create a squadron."),
    Push("e", "FCM delivery", 0,
        "Confirm a remote test push reached this phone. A local refresh alert does not qualify. Never enter a device token."),
    Website("g", "HTTPS link", 0,
        "From another app, tap a trusted https://${BuildConfig.WEB_HOST}/s/… link. Confirm OpenSquadron opens the expected group or proposal."),
}

private const val EXPLORER = "https://explorer.solana.com/tx/"

/** Intentionally limited to canonical public transaction links. No bare keys, prose or custom hosts. */
internal fun publicTransaction(link: String): Boolean {
    if (!link.startsWith(EXPLORER)) return false
    val encoded = link.removePrefix(EXPLORER)
    if (encoded.length !in 64..88) return false
    val signature = runCatching { Base58.signature(encoded) }.getOrNull() ?: return false
    return signature.any { it.toInt() != 0 } && Base58.encode(signature) == encoded
}

internal class Observation private constructor(val observed: Boolean, val refs: List<String>) {
    val summary get() = if (observed) "Reported by tester" else "Tester reported failure"

    companion object {
        fun failed() = Observation(false, emptyList())
        fun observed(check: Check, refs: List<String>, phone: PhoneStatus, prior: Map<Check, Observation>): Observation? {
            if (check == Check.Push && phone.push != Push.Enabled) return null
            if (refs.size != check.urls || refs.distinct().size != refs.size || !refs.all(::publicTransaction)) return null
            if ((prior - check).values.any { entry -> entry.refs.any { it in refs } }) return null
            return Observation(true, refs.toList())
        }
    }
}

internal fun support(caps: WalletCapabilities) = when {
    !caps.signTransactions -> "Sign-only feature not reported"
    caps.implicitSignOnly -> "Legacy protocol supports sign-only implicitly"
    else -> "Sign-only feature advertised"
}

internal fun formats(caps: WalletCapabilities): String {
    val names = buildList {
        if (TxVersion.Legacy in caps.versions) add("legacy")
        if (TxVersion.V0 in caps.versions) add("version 0")
    }
    return "Formats · " + names.joinToString(", ").ifEmpty { "none recognized" }
}

internal fun report(
    eligibility: Eligibility,
    phone: PhoneStatus,
    proof: LocalReceipt?,
    observations: Map<Check, Observation>,
    includeLinks: Boolean,
): String = buildString {
    appendLine("OpenSquadron G-A1 · debug build ${BuildConfig.VERSION_CODE}")
    appendLine("Device profile · ${eligibility.detail}")
    appendLine("App Links · ${phone.links.label}")
    appendLine("Notifications · ${phone.push.label}")
    if (proof == null || eligibility != Eligibility.Ready) {
        appendLine("Local message · no current result")
        appendLine("f · Capability check incomplete")
    } else {
        appendLine("Local message · signature verified on phone at ${Instant.ofEpochMilli(proof.at)}")
        appendLine("Signature fingerprint (SHA-256 of base58) · ${proof.fingerprint}")
        appendLine("f · ${support(proof.capabilities)}")
        appendLine(formats(proof.capabilities))
    }
    appendLine("Manual observations · unverified. No transactions sent by this tool.")
    for (item in Check.entries) {
        val entry = observations[item]
        appendLine("${item.code} · ${item.title} · ${entry?.summary ?: "Not checked"}")
        if (includeLinks) entry?.refs?.forEach { appendLine(it) }
    }
    append("Hardware acceptance requires independent evidence.")
}

@Composable
internal fun ManualChecks(items: Map<Check, Observation>, select: (Check) -> Unit) {
    Panel(Modifier.testTag("a1-checklist")) {
        Heading("Device checklist")
        Note("Record observations from an authorized test. These buttons never make transactions or send pushes.")
        for (item in Check.entries) {
            HorizontalDivider()
            NavRow("${item.code} · ${item.title}", items[item]?.summary ?: "Not checked", "a1-item-${item.code}") {
                select(item)
            }
        }
    }
}

@Composable
internal fun EditObservation(
    item: Check,
    phone: PhoneStatus,
    prior: Map<Check, Observation>,
    save: (Observation?) -> Unit,
    back: () -> Unit,
) {
    var first by remember(item) { mutableStateOf(prior[item]?.refs?.getOrNull(0).orEmpty()) }
    var second by remember(item) { mutableStateOf(prior[item]?.refs?.getOrNull(1).orEmpty()) }
    val links = listOf(first, second).take(item.urls)
    val entry = Observation.observed(item, links, phone, prior)
    Panel(Modifier.testTag("a1-observation")) {
        Heading(item.title)
        Note(item.instructions)
        if (item.urls > 0) {
            Note("Only use a public Solana Explorer transaction link. This tool checks the format offline. It cannot verify the transaction.")
            for (i in links.indices) {
                OutlinedTextField(
                    value = links[i],
                    onValueChange = { input ->
                        if (input.length <= 160) {
                            if (i == 0) first = input else second = input
                        }
                    },
                    label = { Text(if (i == 0) "Public transaction link" else "Second transaction link") },
                    placeholder = { Text("$EXPLORER…") },
                    modifier = Modifier.fillMaxWidth().testTag("a1-url-$i"),
                    singleLine = true,
                )
            }
            if (entry == null && links.all { it.isNotEmpty() }) {
                Message("Each result needs a different Solana Explorer link with a valid signature format.")
            }
        }
        if (item == Check.Push) Note(phone.push.label)
        if (item == Check.Website) Note(phone.links.label)
        OsButton("Record observation", { if (entry != null) save(entry) }, Modifier.testTag("a1-record"),
            enabled = entry != null, wide = true)
        OsButton("Record failed check", { save(Observation.failed()) }, tone = ButtonTone.Secondary, wide = true)
        if (prior[item] != null) TextButton(onClick = { save(null) }) { Text("Clear observation") }
        TextButton(onClick = back) { Text("Back without saving") }
    }
}
