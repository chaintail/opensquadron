package com.opensquadron.app.feature.limits

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.members.AddressReadback
import com.opensquadron.app.feature.members.ChangeRequest
import com.opensquadron.app.feature.members.GovernanceSnapshot
import com.opensquadron.app.feature.members.LimitPrecision
import com.opensquadron.app.feature.members.NATIVE
import com.opensquadron.app.feature.members.PolicyCheck
import com.opensquadron.app.feature.members.PolicyField
import com.opensquadron.app.feature.members.parseSigner
import com.opensquadron.app.feature.members.periodLabel
import com.opensquadron.app.feature.members.roleText
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import opensquadron.chaincore.tx.wire.SquadsPda

@Composable
internal fun LimitForm(
    snapshot: GovernanceSnapshot,
    draft: LimitDraft,
    precision: LimitPrecision?,
    change: (LimitDraft?) -> Unit,
    verify: (String) -> Unit,
    review: (ChangeRequest) -> Unit,
) {
    var error by remember(draft, precision) { mutableStateOf<String?>(null) }
    Heading("Add spending limit")
    Note("The proposal needs approval and execution. After that, listed spenders share the cap without further votes.")
    Panel {
        Heading("Vault and asset")
        PolicyField("Vault number", draft.vault, "s26-vault", numeric = true) { change(draft.copy(vault = it)) }
        val index = vaultNumber(draft.vault)
        if (index != null) KeyText(SquadsPda.vault(snapshot.address.value, index).pubkey, full = true)
        else Note("Enter the number of a funded vault, from 0 to 255.")
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
            for (asset in AssetChoice.entries) {
                OsButton(asset.title, {
                    if (asset != draft.asset) change(draft.copy(asset = asset, amount = "", customMint = ""))
                }, Modifier.weight(1f).testTag("s26-asset-${asset.name}"),
                    tone = if (draft.asset == asset) ButtonTone.Primary else ButtonTone.Secondary, small = true)
            }
        }
        if (draft.asset == AssetChoice.MINT) {
            PolicyField("Mint address", draft.customMint, "s26-mint", lines = 2) {
                change(draft.copy(customMint = it, amount = ""))
            }
        }
        val mint = draft.mint
        when {
            mint == null -> Note("Enter a token mint address.")
            mint != NATIVE -> {
                KeyText(mint, full = true)
                if (precision == null) OsButton("Verify mint", { verify(mint) }, Modifier.testTag("s26-verify"), wide = true)
                else Note("Verified · ${precision.decimals} decimal places")
            }
        }
        if (precision != null) {
            PolicyField("Shared cap", draft.amount, "s26-cap", decimal = true) { change(draft.copy(amount = it)) }
            if (draft.amount.isNotBlank()) {
                val raw = runCatching { limitUnits(draft.amount, precision.decimals) }.getOrNull()
                if (raw != null) Note("${precision.format(raw)} · $raw base units")
            }
        }
    }
    Panel {
        Heading("Spending window")
        for (line in (0..3).chunked(2)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(OsSpacing.sm)) {
                for (period in line) {
                    OsButton(periodLabel(period), { change(draft.copy(period = period)) },
                        Modifier.weight(1f).testTag("s26-period-$period"), small = true,
                        tone = if (draft.period == period) ButtonTone.Primary else ButtonTone.Secondary)
                }
            }
        }
        Note(if (draft.period == 0) "Spend in one or more transfers until the cap runs out. It never resets."
            else "The window starts at execution. The next use after it ends resets the cap. Unspent amounts don’t carry over.")
    }
    Panel {
        Heading("Who can spend")
        Note("Choose people who control their own signing wallets. A proposal-only role doesn’t prevent direct spending.")
        for (member in snapshot.roster.members) key(member.key) {
            val address = member.key
            val canSign = remember(address) { parseSigner(address) != null }
            PolicyCheck(address, address in draft.spenders, "s26-spender-$address",
                detail = if (canSign) roleText(member.permissions.mask) else "Requires a signing wallet",
                enabled = canSign) { selected ->
                change(draft.copy(spenders = if (selected) draft.spenders + address else draft.spenders - address, human = false))
            }
        }
        PolicyCheck("I verified that people control all selected keys", draft.human, "s26-human",
            enabled = draft.spenders.isNotEmpty()) { change(draft.copy(human = it)) }
    }
    Panel {
        Heading("Allowed recipients")
        PolicyCheck("Allow any recipient", draft.unrestricted, "s26-any") {
            change(draft.copy(unrestricted = it, recipients = ""))
        }
        if (draft.unrestricted) Message("A spender can pay anyone without a vote or time lock.")
        else {
            Note("Enter one Solana address per line.")
            PolicyField("Recipient addresses", draft.recipients, "s26-recipients", lines = 6) {
                change(draft.copy(recipients = it))
            }
            draft.recipients.lines().filter { it.isNotBlank() }.take(32).forEach {
                AddressReadback(it, requireSigner = false)
            }
        }
    }
    error?.let { Message(it) }
    OsButton("Review proposal", {
        try {
            review(draft.request(precision))
        } catch (failure: SendStop) {
            error = failure.detail
        }
    }, Modifier.testTag("s26-review"), tone = ButtonTone.Pass, wide = true, enabled = precision != null)
    OsButton("Cancel", { change(null) }, wide = true)
}
