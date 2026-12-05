import ChainCore
import SwiftUI

/// Registers S11 with the iOS shell registry (`App/Shell/Scripts/registry.py`).
/// Inside the app S10 presents `SignSheetView` directly as a system sheet; opening the route
/// through `ShellNavigator` hosts the same sign experience in the Proposals stack.
struct SignFeature: Feature {
    var route: String { "proposal/{multisig}/{index}/sign/{action}" }
    var title: String { "Sign" }
    var placement: Placement { .pushed }
    var order: Int { 0 }
    var screenId: String { "s11" }
    var homeTab: String? { "proposals" }

    func barTitle(_ args: RouteArgs) -> String {
        let action = SignSheetAction(slug: args["action"]) ?? .approve
        return "\(action.placard) #\(args["index"])"
    }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        SignRouteHost(
            multisig: args["multisig"],
            index: args["index"],
            action: SignSheetAction(slug: args["action"]) ?? .approve,
            nav: nav
        )
    }
}

private struct UnconfiguredSignBackend: SignChainBackend {
    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func sendSignedTransaction(_ signedB64: String) async throws -> String {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }

    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        throw SignPrepareError.failed("Configure two independent RPC endpoints in Settings to sign.")
    }
}

private struct SignRouteHost: View {
    let multisig: String
    let index: String
    let action: SignSheetAction
    let nav: ShellNavigator

    @ObservedObject private var store = ProposalsStore.shared

    var body: some View {
        SignRouteControllerHost(
            store: store,
            multisig: multisig,
            index: index,
            action: action,
            nav: nav
        )
    }
}

private struct SignRouteControllerHost: View {
    let store: ProposalsStore
    let nav: ShellNavigator

    @StateObject private var controller: SignSessionController

    @MainActor
    init(store: ProposalsStore, multisig: String, index: String, action: SignSheetAction, nav: ShellNavigator) {
        self.store = store
        self.nav = nav
        if let proposal = store.proposal(multisig: multisig, index: index) ?? store.proposal(index: index) {
            _controller = StateObject(
                wrappedValue: store.makeSignController(for: ActiveSignRequest(proposal: proposal, action: action))
            )
        } else {
            _controller = StateObject(
                wrappedValue: SignSessionController(
                    multisig: multisig,
                    index: index,
                    action: action,
                    wallet: store.wallet ?? DeeplinkWalletManager.shared,
                    backend: store.signBackend ?? UnconfiguredSignBackend()
                )
            )
        }
    }

    var body: some View {
        SignSheetView(
            controller: controller,
            onClose: { nav.back() },
            onConnect: { nav.open("connect") },
            nowOverrideMs: store.nowOverrideMs
        )
        .task { await controller.load() }
    }
}
