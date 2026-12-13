import SwiftUI

/// S05 Home registered as the first tab in the shell.
public struct HomeFeature: Feature {
    public init() {}

    public var route: String { "home" }
    public var title: String { "Home" }
    public var placement: Placement { .tab }
    public var order: Int { 0 }
    public var screenId: String { "s05" }
    public var glyph: KitGlyph? { .treasury }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        HomeFeatureHost(nav: nav)
    }
}

private struct HomeFeatureHost: View {
    @ObservedObject var nav: ShellNavigator
    @EnvironmentObject private var badges: ShellBadges
    @ObservedObject private var identity = IdentityStore.shared

    var body: some View {
        TreasurySurface(nav: nav) { data in
            HomeScreen(
                data: data,
                identity: identity,
                onOpenRoute: { route in
                    if route == "assets" || route == "proposals" { nav.paths[route] = [] }
                    nav.open(route)
                },
                onTransfer: { index, mint in
                    nav.open(SendFeature(), ["vault": String(index), "mint": mint])
                },
                onUpdateProposalBadge: { count in
                    badges.set("proposals", count)
                }
            )
        }
    }
}
