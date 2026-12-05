import SwiftUI

/// Registers S09 Proposals as the third tab of the iOS shell (`App/Shell/Scripts/registry.py`).
struct ProposalsFeature: Feature {
    var route: String { "proposals" }
    var title: String { ProposalWords.proposals }
    var placement: Placement { .tab }
    var order: Int { 2 }
    var screenId: String { "s09" }
    var glyph: KitGlyph? { .queue }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        ProposalsTabHost(nav: nav)
    }
}

private struct ProposalsTabHost: View {
    let nav: ShellNavigator
    @ObservedObject private var store = ProposalsStore.shared

    var body: some View {
        ProposalsScreen(
            store: store,
            nav: nav,
            onConnect: { nav.open("connect") }
        )
    }
}
