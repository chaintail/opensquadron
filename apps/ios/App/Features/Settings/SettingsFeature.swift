import SwiftUI

/// S02 Settings registered in the shell toolbar.
public struct SettingsFeature: Feature {
    public init() {}

    public var route: String { "settings" }
    public var title: String { "Settings" }
    public var placement: Placement { .toolbar }
    public var order: Int { 1 }
    public var screenId: String { "s02" }
    public var glyph: KitGlyph? { .settings }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        SettingsScreen(store: .shared, openNotifications: Self.notificationsAction(nav))
    }

    static func notificationsAction(_ nav: ShellNavigator) -> (() -> Void)? {
        guard nav.layout.entry("notifications")?.feature.placement == .pushed else { return nil }
        return { nav.open("notifications") }
    }
}
