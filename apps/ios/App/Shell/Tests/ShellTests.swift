@testable import OpenSquadron
import SwiftUI
import XCTest

private struct TabFeature: Feature {
    let route: String
    let order: Int
    var title: String { route }
    var placement: Placement { .tab }
    var screenId: String { "t-\(route)" }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

private struct DetailFeature: Feature {
    var route: String { "proposal/{multisig}/{index}" }
    var title: String { "Proposal" }
    var placement: Placement { .pushed }
    var screenId: String { "s10" }
    var links: [String] { ["/s/{multisig}/p/{index}"] }
    var homeTab: String? { "proposals" }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

private struct SquadronsFeature: Feature, SquadronHeader {
    var route: String { "squadrons" }
    var title: String { "Squadrons" }
    var placement: Placement { .sheet }
    var screenId: String { "s03" }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
    func header(_ nav: ShellNavigator) -> some View { Text("Squadron") }
}

private struct SettingsFeature: Feature {
    var route: String { "settings" }
    var title: String { "Settings" }
    var placement: Placement { .toolbar }
    var screenId: String { "s02" }
    var glyph: KitGlyph? { .more }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

private struct BrokenFeature: Feature {
    var route: String { "home/{id}" }
    var title: String { "Home" }
    var placement: Placement { .tab }
    var screenId: String { "s05" }
    var links: [String] { ["s/{other}"] }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

private struct HistoryFeature: Feature {
    let links: [String]
    var route: String { "history/{id}" }
    var title: String { "History" }
    var placement: Placement { .pushed }
    var screenId: String { "history" }
    var optionalLinkArguments: Set<String> { ["cursor"] }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

private struct NumberPanel: DetailPanel {
    var id: String { "venue" }
    func content(_ input: Int) -> some View { Text("\(input)") }
}

final class ShellTests: XCTestCase {
    private let host = "app.opensquadron.com"

    private func layout() -> ShellLayout {
        ShellLayout(
            features: [
                TabFeature(route: "proposals", order: 2), TabFeature(route: "home", order: 0),
                DetailFeature(), SquadronsFeature(), SettingsFeature(),
            ],
            webHost: host
        )
    }

    func testRoutePatterns() {
        XCTAssertEqual(ShellRoutes.argumentNames("proposal/{multisig}/{index}"), ["multisig", "index"])
        XCTAssertEqual(ShellRoutes.fill("proposal/{multisig}/{index}", ["multisig": "AbC", "index": "3"]), "proposal/AbC/3")
        XCTAssertNil(ShellRoutes.fill("proposal/{multisig}/{index}", ["multisig": "AbC"]))
        XCTAssertEqual(ShellRoutes.match("proposal/{multisig}/{index}", "proposal/AbC/3"), ["multisig": "AbC", "index": "3"])
        XCTAssertNil(ShellRoutes.match("proposal/{multisig}/{index}", "proposal/AbC"))
        XCTAssertNil(ShellRoutes.match("proposal/{multisig}", "squadron/AbC"))
    }

    func testLinkForms() {
        XCTAssertEqual(ShellRoutes.linkPath(URL(string: "opensquadron://s/AbC/p/3")!, webHost: host), "/s/AbC/p/3")
        XCTAssertEqual(ShellRoutes.linkPath(URL(string: "https://app.opensquadron.com/s/AbC/p/3")!, webHost: host), "/s/AbC/p/3")
        XCTAssertNil(ShellRoutes.linkPath(URL(string: "https://elsewhere.example/s/AbC/p/3")!, webHost: host))
        XCTAssertNil(ShellRoutes.linkPath(URL(string: "http://app.opensquadron.com/s/AbC/p/3")!, webHost: host))
    }

    func testLinkContextStillRequiresEveryRouteArgument() {
        let valid = HistoryFeature(links: ["/history/{id}", "/history/{id}/at/{cursor}"])
        XCTAssertEqual(ShellLayout.problems([ShellEntry(valid)]), [])
        for path in ["/history/{cursor}", "/history/{id}/{other}", "/history/{id}/{id}"] {
            let problems = ShellLayout.problems([ShellEntry(HistoryFeature(links: [path]))])
            XCTAssertEqual(problems, ["history/{id}: link \(path) must name the route's arguments"])
        }
    }

    func testLayoutSortsAndPlaces() {
        let l = layout()
        XCTAssertEqual(l.tabs.map(\.id), ["home", "proposals"])
        XCTAssertEqual(l.toolbar.map(\.id), ["settings"])
        XCTAssertNotNil(l.header)
        XCTAssertEqual(l.resolve("proposal/AbC/3"), ShellRoute(pattern: "proposal/{multisig}/{index}", args: RouteArgs(["multisig": "AbC", "index": "3"])))
        XCTAssertEqual(l.resolve(link: URL(string: "opensquadron://s/AbC/p/3")!)?.args["index"], "3")
        XCTAssertNil(l.resolve(link: URL(string: "opensquadron://s/AbC")!))
    }

    func testLayoutRulesNameEachBreak() {
        let problems = ShellLayout.problems([ShellEntry(BrokenFeature()), ShellEntry(TabFeature(route: "home/{id}", order: 0))])
        XCTAssertTrue(problems.contains("Two features share the route home/{id}"))
        XCTAssertTrue(problems.contains("home/{id}: tab, toolbar and sheet routes take no arguments"))
        XCTAssertTrue(problems.contains("home/{id}: link s/{other} must start with /"))
        XCTAssertTrue(problems.contains("home/{id}: link s/{other} must name the route's arguments"))
        XCTAssertTrue(ShellLayout.problems(layout().entries).isEmpty)
    }

    func testNavigatorOpensEachPlacement() {
        let nav = ShellNavigator(layout: layout())
        XCTAssertEqual(nav.selectedTab, "home")
        nav.open("settings")
        XCTAssertEqual(nav.paths["home"]?.map(\.pattern), ["settings"])
        nav.back()
        XCTAssertEqual(nav.paths["home"]?.count, 0)
        nav.open("squadrons")
        XCTAssertEqual(nav.sheet?.pattern, "squadrons")
        nav.open("proposals")
        XCTAssertNil(nav.sheet)
        XCTAssertEqual(nav.selectedTab, "proposals")
    }

    func testLinkOpensInItsHomeTabOnAFreshStack() {
        let nav = ShellNavigator(layout: layout())
        nav.open("settings")
        nav.open("squadrons")
        XCTAssertTrue(nav.openLink(URL(string: "https://app.opensquadron.com/s/AbC/p/7")!))
        XCTAssertNil(nav.sheet)
        XCTAssertEqual(nav.selectedTab, "proposals")
        XCTAssertEqual(nav.paths["proposals"]?.map(\.id), ["proposal/AbC/7"])
        XCTAssertEqual(nav.paths["home"]?.map(\.pattern), ["settings"], "the other tab keeps its stack")
        XCTAssertFalse(nav.openLink(URL(string: "opensquadron://unknown")!))
    }

    func testPanelsKeepTheirInputType() {
        XCTAssertNotNil(NumberPanel().erased(as: Int.self))
        XCTAssertNil(NumberPanel().erased(as: String.self))
        XCTAssertEqual(ShellPanels.order, ["venue", "intel", "why"])
    }

    func testRegistryLoadsAsALayout() {
        let l = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        XCTAssertTrue(ShellLayout.problems(l.entries).isEmpty)
        XCTAssertEqual(ShellRegistry.webHost, host)
    }

    func testFixtureRoutes() throws {
        let files: [String: String] = [
            "core/snapshot.json": #"{"multisig":"AbC","slot":381245117}"#,
            "core/positions.json": "[]",
        ]
        let read: (String, String) -> Data? = { files["\($0)/\($1)"].map { Data($0.utf8) } }
        let health = FixtureRoutes.respond("/v1/health", read: read)
        XCTAssertEqual(health.status, 200)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: health.body) as? [String: Any])
        XCTAssertEqual(body["slot"] as? Int, 381_245_117)
        XCTAssertEqual(FixtureRoutes.respond("/v1/squadrons/AbC/positions", read: read).status, 200)
        XCTAssertEqual(FixtureRoutes.respond("/v1/squadrons/Other/positions", read: read).status, 404)
        XCTAssertEqual(FixtureRoutes.respond("/fixtures/core/positions.json", read: read).status, 200)
        XCTAssertEqual(FixtureRoutes.respond("/fixtures/../snapshot.json", read: read).status, 404)
        XCTAssertNotNil(ShellFixtures.data("core", "snapshot.json"), "the Debug bundle carries the contract fixtures")
    }
}
