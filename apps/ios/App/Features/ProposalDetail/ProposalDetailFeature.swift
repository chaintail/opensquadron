import SwiftUI

/// Pushed S10 Proposal Detail feature registered for both in-app navigation and deep links
/// (`opensquadron://s/.../p/...` and `https://<web host>/s/.../p/...`).
public struct ProposalDetailFeature: Feature {
    public var route: String { "proposal/{multisig}/{index}" }
    public var title: String { "Proposal" }
    public var placement: Placement { .pushed }
    public var order: Int { 0 }
    public var screenId: String { "s10" }
    public var links: [String] { ["/s/{multisig}/p/{index}"] }
    public var homeTab: String? { "proposals" }

    public init() {}

    public func barTitle(_ args: RouteArgs) -> String {
        let index = args["index"]
        return index.isEmpty ? title : "#\(index)"
    }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        ProposalDetailRouteHost(multisig: args["multisig"], index: args["index"], nav: nav)
    }
}

private struct ProposalDetailRouteHost: View {
    let multisig: String
    let index: String
    let nav: ShellNavigator
    @ObservedObject private var store = ProposalsStore.shared

    var body: some View {
        ProposalDetailScreen(
            store: store,
            proposalIndex: index,
            proposalMultisig: multisig,
            nav: nav,
            onConnect: { nav.open("connect") }
        )
    }
}
