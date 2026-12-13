import SwiftUI

/// S01 Connect registered in the shell toolbar. Also provides direct navigation to S02 Settings.
public struct ConnectFeature: Feature {
    public init() {}

    public var route: String { "connect" }
    public var title: String { "Connect" }
    public var placement: Placement { .toolbar }
    public var order: Int { 0 }
    public var screenId: String { "s01" }
    public var glyph: KitGlyph? { .wallet }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        ConnectFeatureHost(nav: nav)
    }
}

private struct ConnectFeatureHost: View {
    @ObservedObject var nav: ShellNavigator
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var squadrons = SquadronsStore.shared

    var body: some View {
        ConnectScreen(
            identity: identity,
            settings: settings,
            savedSquadrons: squadrons.activeRows,
            onOpenSquadron: { multisig in
                squadrons.openSquadron(multisig)
                nav.back()
                nav.paths["home"] = []
                nav.open("home")
            },
            onManageSquadrons: { nav.open("squadrons") }
        )
    }
}
