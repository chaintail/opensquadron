import SwiftUI

/// Pushed S10 Proposal Detail feature ready for deep-link registration (`opensquadron://s/.../p/...`
/// and `https://<web host>/s/.../p/...`) once `App/Shell/Scripts/registry.py` registers additional
/// feature types per folder or moves this into its own feature folder.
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
        ProposalDetailRouteHost(index: args["index"], nav: nav)
    }
}

private struct ProposalDetailRouteHost: View {
    let index: String
    let nav: ShellNavigator
    @StateObject private var store: ProposalsStore

    init(index: String, nav: ShellNavigator) {
        self.index = index
        self.nav = nav
        #if DEBUG
        _store = StateObject(wrappedValue: ProposalsStore.debugDefault())
        #else
        _store = StateObject(wrappedValue: ProposalsStore(loadState: .loading))
        #endif
    }

    var body: some View {
        ProposalDetailScreen(store: store, proposalIndex: index, nav: nav)
    }
}
