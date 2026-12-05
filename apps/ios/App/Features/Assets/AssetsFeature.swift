import SwiftUI

/// S06 Assets (read-only on iPhone) registered as the second tab in the shell.
public struct AssetsFeature: Feature {
    public init() {}

    public var route: String { "assets" }
    public var title: String { "Assets" }
    public var placement: Placement { .tab }
    public var order: Int { 1 }
    public var screenId: String { "s06" }
    public var glyph: KitGlyph? { .assets }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        AssetsFeatureHost()
    }
}

private struct AssetsFeatureHost: View {
    @ObservedObject private var data = TreasuryDataStore.shared

    var body: some View {
        AssetsScreen(data: data)
    }
}
