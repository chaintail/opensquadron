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
        guard let action = SignSheetAction(slug: args["action"]), action != .approveAndExecute else { return "Review" }
        return "\(action.placard) #\(args["index"])"
    }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        SignRouteHost(
            multisig: args["multisig"],
            index: args["index"],
            action: SignSheetAction(slug: args["action"]),
            nav: nav
        )
    }
}

private struct SignRouteHost: View {
    let multisig: String
    let index: String
    let action: SignSheetAction?
    let nav: ShellNavigator

    @ObservedObject private var store = ProposalsStore.shared

    var body: some View {
        if let action, action != .approveAndExecute, store.selectedMultisig == multisig,
           let number = UInt64(index), number > 0, String(number) == index {
            SignRouteControllerHost(
                store: store,
                multisig: multisig,
                index: index,
                action: action,
                nav: nav
            )
            .id(store.scopeID)
        } else {
            VStack(spacing: TreasuryStyle.inset) {
                Label("Review unavailable", systemImage: "exclamationmark.circle")
                    .font(.headline)
                Text("Open the proposal in the selected squadron and choose an available action.")
                    .foregroundStyle(TreasuryStyle.muted)
                    .multilineTextAlignment(.center)
                Button("Go back") { nav.back() }
                    .buttonStyle(.bordered)
                    .frame(minHeight: TreasuryStyle.target)
            }
            .padding(TreasuryStyle.section)
        }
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
        let proposal = store.proposal(multisig: multisig, index: index)
        _controller = StateObject(
            wrappedValue: store.makeSignController(
                multisig: multisig,
                index: index,
                action: action,
                projection: proposal
            )
        )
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
