package com.opensquadron.app.feature.create

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.home.HomeFeature
import com.opensquadron.app.feature.members.AddressReadback
import com.opensquadron.app.feature.members.GovernanceDestination
import com.opensquadron.app.feature.members.GovernancePage
import com.opensquadron.app.feature.members.GovernancePlan
import com.opensquadron.app.feature.members.NO_COLLECTOR
import com.opensquadron.app.feature.members.PermissionEditor
import com.opensquadron.app.feature.members.PolicyCheck
import com.opensquadron.app.feature.members.PolicyField
import com.opensquadron.app.feature.members.ProgramTerms
import com.opensquadron.app.feature.members.TimeLockField
import com.opensquadron.app.feature.members.programTerms
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.sol
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import com.opensquadron.app.ui.kit.TagTone
import com.opensquadron.app.ui.kit.ToneTag
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Address

object CreateFeature : Feature {
    override val route = "create"
    override val title = "Create a squadron"
    override val screenId = "s04"
    override val order = 9
    override val placement = Placement.Menu

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        GovernanceDestination(creating = true, nav = nav) { flow, session ->
            val actor = requireNotNull(session.member)
            var draft by remember(flow) { mutableStateOf(CreationDraft.initial(actor)) }
            var terms by remember(flow) { mutableStateOf<ProgramTerms?>(null) }
            var temporary by remember(flow) { mutableStateOf<TemporaryCreationKey?>(null) }
            val current = if (flow.review != null) temporary else null
            DisposableEffect(flow, current) {
                onDispose { current?.close() }
            }
            GovernancePage(flow, nav, load = {
                terms = null
                terms = flow.workflow.rpc.programTerms()
            }, openCreated = { attempt ->
                flow.launch("Opening your new squadron…") {
                    flow.workflow.rpc.mainnet()
                    val address = Address(attempt.multisig)
                    val identity = when (val read = readSquadronIdentity(address, session.endpoints)) {
                        is IdentityRead.Verified -> read.identity
                        IdentityRead.Mismatch -> throw SendStop(STOP)
                        else -> throw SendStop("Couldn’t verify your new squadron yet. Try opening it again.")
                    }
                    ensureTransfer(identity.address == address && identity.slot >= attempt.minSlot &&
                        session.directory.session().member == actor && session.directory.open(identity, session.endpoints),
                        "Wallet or providers changed. Open this address from Squadrons.")
                    if (draft.name.isNotBlank()) session.directory.rename(address, draft.name)
                    nav.open(HomeFeature.route)
                }
            }) {
                val program = terms
                if (program != null) {
                    CreationForm(actor, draft, program, change = { flow.issue = null; draft = it }) { form ->
                        flow.launch("Checking costs and the new address…") {
                            val seed = withContext(Dispatchers.Default) { TemporaryCreationKey.generate() }
                            try {
                                val order = form.order(actor, seed.address, program.treasury)
                                flow.preview(GovernancePlan.create(order, program), seed)
                                temporary = seed
                            } catch (error: Exception) {
                                seed.close()
                                throw error
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun CreationForm(
    actor: Address,
    draft: CreationDraft,
    terms: ProgramTerms,
    change: (CreationDraft) -> Unit,
    review: (CreationDraft) -> Unit,
) {
    var error by remember(draft) { mutableStateOf<String?>(null) }
    Panel(Modifier.testTag("s04")) {
        Note("Solana mainnet")
        Text("Share control of a vault", style = MaterialTheme.typography.headlineSmall)
        Note("Choose who can propose, approve and execute. Members control changes through a vote.")
        PolicyField("Name on this phone", draft.name, "s04-name") { change(draft.copy(name = it)) }
        Note("Optional. Saved here when you open the new squadron.")
    }
    Heading("Members")
    Note("Use signing wallet addresses. Automated members can propose only.")
    for ((index, entry) in draft.members.withIndex()) key(entry.id) {
        Panel(Modifier.testTag("s04-member-${entry.id}")) {
            if (entry.id == 0) {
                ToneTag(TagTone.You, "You")
                KeyText(actor.value, full = true)
                Note("This connected wallet pays the fees and rent.")
                for ((bit, label) in listOf(1 to "Propose", 2 to "Vote", 4 to "Execute")) {
                    PolicyCheck(label, entry.mask and bit != 0, "s04-role-0-$bit") { enabled ->
                        val next = if (enabled) entry.mask or bit else entry.mask and bit.inv()
                        change(draft.update(entry.copy(mask = next)))
                    }
                }
            } else {
                Heading("Member ${index + 1}")
                PolicyField("Signing address", entry.wallet, "s04-wallet-${entry.id}", lines = 2) {
                    change(draft.update(entry.copy(wallet = it)))
                }
                AddressReadback(entry.wallet)
                PermissionEditor(entry.mask, entry.automated, "s04-role-${entry.id}",
                    onMask = { change(draft.update(entry.copy(mask = it))) },
                    onAutomation = { change(draft.update(entry.copy(automated = it, mask = 1))) })
                TextButton(onClick = { change(draft.remove(entry.id)) },
                    modifier = Modifier.testTag("s04-remove-${entry.id}")) { Text("Remove member ${index + 1}") }
            }
        }
    }
    if (draft.members.size < 16) {
        OsButton("Add another member", { change(draft.add()) }, Modifier.testTag("s04-add"), wide = true)
    } else Note("Up to 16 founding members. Additional members can be proposed once the squadron is created.")
    Panel {
        Heading("Approvals")
        PolicyField("Votes needed", draft.threshold, "s04-threshold", numeric = true) { change(draft.copy(threshold = it)) }
        val count = draft.voters
        when (val needed = draft.needed) {
            null -> Message(if (count > 0) "Choose a threshold from 1 to $count." else "Give at least one member a vote.")
            1 -> Message("One member can approve alone. Choose a higher threshold to require shared approval.")
            else -> Note("$needed of $count voters must approve.")
        }
        Heading("Time lock")
        TimeLockField(draft.delaySeconds, "s04-delay") { change(draft.copy(delaySeconds = it)) }
    }
    Panel {
        Heading("Account rent")
        PolicyCheck("Return rent to Vault 0", draft.collectToVault, "s04-collect",
            "Reclaim rent from closed proposal and transaction accounts.") { change(draft.copy(collectToVault = it)) }
        if (!draft.collectToVault) Message(NO_COLLECTOR)
        Note("Creation fee · ${sol(terms.fee)}")
        Note("Both providers confirmed this fee at slot ${terms.slot}. Account rent and network fees are calculated at review.")
    }
    PolicyCheck("I verified that people control all voting and execution keys", draft.human, "s04-human") {
        change(draft.copy(human = it))
    }
    error?.let { Message(it, modifier = Modifier.testTag("s04-error")) }
    OsButton("Review new squadron", {
        try {
            draft.validate(actor)
            review(draft)
        } catch (failure: SendStop) {
            error = failure.detail
        }
    }, Modifier.testTag("s04-review"), tone = ButtonTone.Pass, wide = true)
}
