package com.opensquadron.app.feature.send

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.addressbook.AddressBook
import com.opensquadron.app.feature.addressbook.rememberBook
import com.opensquadron.app.feature.addressbook.rememberContacts
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.members.CONFIG_PENDING
import com.opensquadron.app.feature.members.MembersFeature
import com.opensquadron.app.feature.links.AppLinks
import com.opensquadron.app.feature.settings.SettingsFeature
import com.opensquadron.app.feature.swap.SWAP_PENDING
import com.opensquadron.app.feature.swap.SwapFeature
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Page
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.SquadronsFeature
import com.opensquadron.app.feature.squadrons.rememberSquadronSession
import com.opensquadron.app.shell.Feature
import com.opensquadron.app.shell.Placement
import com.opensquadron.app.shell.RouteArgs
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.shell.generated.ShellRegistry
import com.opensquadron.app.shell.theme.OsSpacing
import com.opensquadron.app.ui.kit.OsButton
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import opensquadron.chaincore.model.Address

object SendFeature : Feature {
    override val route = "send/{multisig}/{vault}"
    override val title = "Send"
    override val screenId = "s07"
    override val placement = Placement.Pushed

    internal fun routeTo(multisig: Address, index: Int) = "send/${multisig.value}/$index"

    @Composable
    override fun Screen(args: RouteArgs, nav: ShellNavigator) {
        val lock by AppLock.Main.state.collectAsState()
        if (lock == LockState.Locked) return
        val session = rememberSquadronSession()
        val multisig = args.optional("multisig")?.let { AppLinks.parseAddress(it) }
        val index = parseVaultIndex(args.optional("vault"))
        if (multisig == null || multisig != session.active || index == null) {
            Page {
                Message("Open the selected vault from Assets before sending.")
                OsButton("Choose squadron", { nav.open(SquadronsFeature.route) }, wide = true)
            }
            return
        }
        val app = LocalContext.current.applicationContext
        key(multisig, index, session.member, session.endpoints) {
            val prior = remember { runCatching { DeviceTransferJournal(app).load(multisig.value) } }
            val member = session.member
            val previous = prior.getOrNull()?.proposal
            when {
                prior.isFailure -> Page {
                    Message("Couldn’t read the previous transfer. Check proposal history before trying again.")
                }
                previous != null && previous.creator != member?.value -> Page {
                    Note("Connect the wallet that started transfer proposal #${previous.index} to check its status.")
                    com.opensquadron.app.ui.kit.KeyText(previous.creator, full = true)
                    OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
                }
                member == null -> Page {
                    Note("Connect an initiating wallet to propose a transfer.")
                    OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
                }
                else -> {
                    val scope = SendScope(multisig, index, member, session.endpoints)
                    val workflow = remember(scope) {
                        TransferWorkflow.live(app, scope) { expected ->
                            val current = session.directory.session()
                            AppLock.Main.state.value != LockState.Locked && current.active == expected.multisig &&
                                current.member == expected.creator && current.endpoints == expected.endpoints
                        }
                    }
                    SendScreen(scope, workflow, rememberBook(multisig), nav, ShellRegistry.features) {
                        loadSendBalances(scope)
                    }
                }
            }
        }
    }
}

internal fun parseVaultIndex(text: String?): Int? = text?.toIntOrNull()?.takeIf { it in 0..255 && it.toString() == text }

@Composable
internal fun SendScreen(
    scope: SendScope,
    workflow: TransferWorkflow,
    book: AddressBook,
    nav: ShellNavigator,
    features: List<Feature>,
    load: suspend () -> SendBalances,
) {
    val work = rememberCoroutineScope()
    val contacts = rememberContacts(book)
    var refresh by remember { mutableStateOf(0) }
    var assets by remember { mutableStateOf<SendBalances?>(null) }
    var fields by remember { mutableStateOf(SendFields()) }
    var review by remember { mutableStateOf<TransferReview?>(null) }
    var result by remember { mutableStateOf<TransferResult?>(null) }
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var inputProblem by remember { mutableStateOf<String?>(null) }

    suspend fun handleFailure(failure: Exception) {
        val message = transferProblem(failure)
        error = message
        review = null
        assets = null
        try {
            result = workflow.pending(scope.multisig.value)?.let { TransferResult.Pending(it) }
        } catch (storage: Exception) {
            error = transferProblem(storage)
        }
    }

    fun runCheck(label: String, block: suspend () -> Unit) {
        if (busy != null) return
        busy = label
        error = null
        work.launch {
            try {
                block()
            } catch (failure: Exception) {
                handleFailure(failure)
            } finally {
                busy = null
            }
        }
    }

    LaunchedEffect(refresh) {
        busy = "Checking wallet and vault…"
        result = null
        assets = null
        review = null
        error = null
        inputProblem = null
        try {
            val pending = workflow.pending(scope.multisig.value)
            if (pending == null) {
                val current = load()
                assets = current
                if (fields.payment == null && current.assets.none { it.mint == fields.mint }) {
                    fields = fields.selectAsset(current.assets.first().mint)
                    inputProblem = "The selected token is no longer available. Amounts were cleared."
                }
            } else result = workflow.reconcile(pending)
        } catch (failure: Exception) {
            handleFailure(failure)
        } finally {
            busy = null
        }
    }

    // A bounded foreground read can finish confirmation. No retry ever resubmits signed bytes.
    val outstanding = (result as? TransferResult.Pending)?.attempt
    LaunchedEffect(outstanding, refresh) {
        val pending = outstanding ?: return@LaunchedEffect
        if (error != null) return@LaunchedEffect
        repeat(3) {
            delay(3_000)
            if (busy != null || result !is TransferResult.Pending) return@LaunchedEffect
            try {
                result = workflow.reconcile(pending)
            } catch (failure: Exception) {
                handleFailure(failure)
                return@LaunchedEffect
            }
        }
    }

    val ready = review
    val stage = result
    val available = assets
    BackHandler(enabled = ready != null && busy == null) { review = null }
    Page {
        Column(Modifier.fillMaxWidth().testTag("s07"), verticalArrangement = Arrangement.spacedBy(OsSpacing.lg)) {
            when {
                busy != null -> Panel {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Note(busy.orEmpty())
                    Note("Vault ${scope.vaultIndex} · Solana mainnet")
                }
                stage is TransferResult.Created -> Receipt(stage, nav, features)
                stage is TransferResult.Pending -> {
                    error?.let { Message(it) }
                    Pending(stage.attempt, retry = { refresh++ })
                }
                stage is TransferResult.Stopped || error != null -> {
                    val detail = (stage as? TransferResult.Stopped)?.detail ?: error.orEmpty()
                    Message(detail, modifier = Modifier.testTag("s07-error"))
                    OsButton("Refresh balances", { refresh++ }, wide = true)
                    if (detail == STOP || detail == UNAVAILABLE) {
                        OsButton("Check endpoints", { nav.open(SettingsFeature.route) }, wide = true)
                    }
                    if (detail == CONFIG_PENDING) {
                        OsButton("Check settings proposal", { nav.open(MembersFeature.route) }, wide = true)
                    }
                    if (detail == SWAP_PENDING) {
                        OsButton("Check swap status", { nav.open(SwapFeature.route) }, wide = true)
                    }
                    if (detail == NOT_INITIATOR) {
                        OsButton("Change wallet", { nav.open(ConnectFeature.route) }, wide = true)
                    }
                    OsButton("Back to vault", { nav.back() }, wide = true)
                }
                ready != null -> {
                    val names = contacts.associate { it.address.value to it.name }
                    Review(ready, names[ready.proposal.recipient], otherNames = names, edit = { review = null }, submit = {
                        runCheck("Checking the proposal…") {
                            result = workflow.submit(ready) { busy = it }
                            review = null
                        }
                    })
                }
                available != null && fields.payment?.current(available) == false -> {
                    Message("The payment source changed. Recheck the request before preparing a proposal.",
                        modifier = Modifier.testTag("s07-request-stale"))
                    OsButton("Refresh balances", { refresh++ }, wide = true)
                    OsButton("Discard draft", {
                        fields = SendFields()
                        refresh++
                    }, Modifier.testTag("s07-request-discard"), wide = true)
                }
                available != null -> {
                    val selected = available.assets.single { it.mint == fields.mint }
                    SendForm(scope, available, selected, fields, book, contacts, inputProblem,
                        change = {
                            if (busy == null) {
                                fields = it
                                inputProblem = null
                                review = null
                            }
                        },
                        refresh = { refresh++ },
                        copyPayment = { offer, stillOpen ->
                            fun current() = stillOpen() && offer.scope == scope && offer.fields === fields &&
                                offer.balances === assets && busy == null && review == null && result == null
                            if (current()) {
                                try {
                                    val latest = workflow.recheckPayment(scope, load)
                                    if (current()) {
                                        val copied = offer.copyAfter(latest)
                                        assets = latest
                                        fields = copied
                                        inputProblem = null
                                    }
                                } catch (failure: Exception) {
                                    val problem = transferProblem(failure)
                                    if (current()) {
                                        assets = null
                                        error = problem
                                    }
                                }
                            }
                        },
                        preview = {
                            val inputs = fields
                            val draft = try {
                                inputs.draft(scope, selected)
                            } catch (failure: SendStop) {
                                inputProblem = failure.detail
                                null
                            }
                            if (draft != null) runCheck("Simulating the transfer and proposal…") {
                                val checked = workflow.preview(draft, available.minSlot)
                                ensureTransfer(inputs == fields && available === assets, CHANGED)
                                review = checked
                            }
                        },
                    )
                }
            }
        }
    }
}
