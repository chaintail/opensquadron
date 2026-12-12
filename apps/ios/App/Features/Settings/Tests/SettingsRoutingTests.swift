@testable import OpenSquadron
import SwiftUI
import XCTest

private struct NotificationRouteFixture: Feature {
    let placement: Placement
    let route = "notifications"
    let title = "Notifications"
    let screenId = "notifications"

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { Text(title) }
}

@MainActor
final class SettingsRoutingTests: XCTestCase {
    func testOnlyRegisteredPushedNotificationsAreReachableFromSettings() async throws {
        let root: [any Feature] = [HomeFeature(), SettingsFeature()]
        func navigator(_ features: [any Feature]) -> ShellNavigator {
            ShellNavigator(layout: ShellLayout(features: features, webHost: "example.test"))
        }
        XCTAssertNil(SettingsFeature.notificationsAction(navigator(root)))
        XCTAssertNil(SettingsFeature.notificationsAction(navigator(root + [NotificationRouteFixture(placement: .sheet)])))
        let nav = navigator(root + [NotificationRouteFixture(placement: .pushed)])
        nav.open("settings")
        let open = try XCTUnwrap(SettingsFeature.notificationsAction(nav))
        open()
        XCTAssertEqual(nav.paths["home"]?.map(\.pattern), ["settings", "notifications"])
        XCTAssertNil(nav.sheet)
        nav.back()
        XCTAssertEqual(nav.paths["home"]?.map(\.pattern), ["settings"])
    }
}
