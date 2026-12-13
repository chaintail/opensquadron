package com.opensquadron.app.push

import android.content.Context
import com.opensquadron.app.BuildConfig
import com.opensquadron.app.auth.AppLock
import com.opensquadron.app.auth.LockState
import com.opensquadron.app.feature.members.verifiedRoster
import com.opensquadron.app.feature.notifications.LocalAlerts
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.bytes
import com.opensquadron.app.feature.sign.SignTransactionVerifier
import com.opensquadron.app.feature.sign.VerifiedEvidenceStore
import com.opensquadron.app.feature.squadrons.SquadronDirectory
import com.opensquadron.app.feature.squadrons.SquadronSession
import com.opensquadron.app.wallet.MemberAlertSignIn
import com.opensquadron.app.wallet.MwaWalletTransport
import com.opensquadron.app.wallet.PreferencesAuthorizationStore
import com.opensquadron.app.wallet.WalletBridge
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.tx.wire.SquadsPda

internal fun SquadronSession.alertScope(): AlertScope? {
    return AlertScope(member ?: return null, active ?: return null, endpoints)
}

/** Both mainnet RPC providers must agree. A saved address or a push payload is never evidence. */
internal object DeviceAlertVerifier : AlertVerifier {
    override suspend fun verify(scope: AlertScope, requireMember: Boolean, index: String?) {
        val rpc = DualTransferRpc(scope.endpoints)
        rpc.mainnet()
        if (!requireMember) return // Owner can still remove a device after offboarding.
        val address = scope.multisig.value
        val proposal = index?.let { SquadsPda.proposal(address, it) }
        val accounts = rpc.verified(listOfNotNull(address, proposal?.pubkey), 0)
        val roster = verifiedRoster(accounts[address], address)
        require(roster.members.any { it.key == scope.member.value })
        if (proposal != null) {
            val info = requireNotNull(accounts[proposal.pubkey])
            require(!info.executable && info.address.value == proposal.pubkey)
            val value = SquadsAccounts.decode(info.owner.value, info.bytes(), "Proposal") as ProposalAccount
            require(value.bump == proposal.bump && value.multisig == address && value.transactionIndex == index)
        }
    }
}

internal fun trustedAlertBuild(api: String, host: String) =
    api.removeSuffix("/") == MemberAlertSignIn.API && "https://$host" == MemberAlertSignIn.APP

/** Process-level owner. The service can be the first application component created. */
internal class MemberAlerts private constructor(private val app: Context) {
    val trusted = trustedAlertBuild(BuildConfig.SERVER_URL, BuildConfig.WEB_HOST)
    val available get() = trusted && BuildConfig.PUSH_ENABLED && FirebasePush.project != null
    @Volatile var foreground = false
    private val refreshes = MutableStateFlow(0L)
    val refresh = refreshes.asStateFlow()
    private val directory = SquadronDirectory(app)
    private val local = LocalAlerts(app)
    private val bridge by lazy {
        WalletBridge(MwaWalletTransport.Main, SignTransactionVerifier(VerifiedEvidenceStore()),
            PreferencesAuthorizationStore(app), trips = AppLock.Main)
    }
    val registrar = PushRegistrar(
        active = { directory.session().alertScope() },
        trusted = { trusted },
        project = { if (BuildConfig.PUSH_ENABLED) FirebasePush.project else null },
        allowed = { local.allowed },
        journal = DeviceJournal(app),
        token = FirebasePush,
        signer = AlertSigner { proof, valid ->
            bridge.authenticateAlerts(proof) { AppLock.Main.state.value != LockState.Locked && valid() }
        },
        verifier = DeviceAlertVerifier,
        api = HttpDeviceEndpoint(),
        clearNotifications = { PushNotifier(app).cancelRemote() },
    )

    /** Reuse the single member bridge, never an alert session or any push capability. */
    suspend fun authenticateReview(
        scope: AlertScope,
        proof: MemberAlertSignIn,
        current: () -> Boolean,
    ): String {
        require(trusted && proof.member == scope.member.value && proof.multisig == scope.multisig.value)
        return bridge.authenticateAgentReview(proof) {
            AppLock.Main.state.value != LockState.Locked && current() && directory.session().alertScope() == scope
        }
    }

    fun tokenChanged(token: String) {
        registrar.tokenChanged(token)
        refreshes.value++
    }

    companion object {
        @Volatile private var instance: MemberAlerts? = null
        fun get(context: Context): MemberAlerts = instance ?: synchronized(this) {
            instance ?: MemberAlerts(context.applicationContext).also { instance = it }
        }
    }
}
