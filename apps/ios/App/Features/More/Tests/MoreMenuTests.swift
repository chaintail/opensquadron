@testable import OpenSquadron
import UIKit
import XCTest

final class MoreMenuTests: XCTestCase {
    private let address = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a"

    func testWithoutASquadronThereAreNoUnusablePaymentActions() {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let menu = MoreMenu(layout: layout, multisig: nil, name: nil, mode: .none)
        let items = menu.groups.flatMap(\.items)
        XCTAssertEqual(items.first?.id, "squadrons")
        XCTAssertTrue(items.contains { $0.id == "connect" })
        XCTAssertFalse(items.contains { ["members", "activity", "limits", "send", "swap", "create"].contains($0.id) })
    }

    func testOnlyConnectedWalletSeesCreationAlongsideOpen() {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let review = MoreMenu(layout: layout, multisig: address, name: "Operations", mode: .watch(address))
        XCTAssertFalse(review.groups.flatMap(\.items).contains { $0.id == "create" })
        let menu = MoreMenu(layout: layout, multisig: nil, name: nil, mode: .wallet(.phantom, address))
        XCTAssertEqual(menu.groups.first?.items.map(\.id), ["squadrons", "create"])
    }

    @MainActor func testEveryMenuDestinationOpensAndReturnsToMore() {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let nav = ShellNavigator(layout: layout)
        nav.open("more")
        XCTAssertEqual(nav.selectedTab, "more")
        let menu = MoreMenu(layout: layout, multisig: address, name: "Operations", mode: .watch(address))
        let items = menu.groups.flatMap(\.items)
        XCTAssertEqual(Set(items.map(\.id)).count, items.count)
        XCTAssertEqual(items.first?.detail, "Operations · " + KitTime.shortKey(address))
        XCTAssertTrue(items.contains { $0.id == "connect" && $0.detail.hasPrefix("Watching ") })
        for id in ["send", "squadrons", "address-book", "connect", "settings", "members", "limits", "activity"] {
            XCTAssertTrue(items.contains { $0.id == id }, id)
        }
        for item in items {
            XCTAssertNotNil(UIImage(systemName: item.symbol), item.symbol)
            nav.open(item.id)
            XCTAssertEqual(nav.sheet?.pattern ?? nav.paths["more"]?.last?.pattern, item.id)
            nav.back()
            XCTAssertEqual(nav.selectedTab, "more")
            XCTAssertNil(nav.sheet)
            XCTAssertTrue(nav.paths["more", default: []].isEmpty)
        }
    }
}
