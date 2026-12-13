import ChainCore
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

/// End-to-end verification and real-shell walkthrough capture across every registered screen
/// (start, connect, squadrons, home, assets, proposals, proposal detail with warning, sign sheet
/// at rest / holding / done, settings) in both light and dark appearances.
/// Writes 22 PNGs when `IOS_WALKTHROUGH_DIR` is set in the simulator environment.
final class ShellWalkthroughTests: XCTestCase {
    func testAllScreensRegisteredAndReachableThroughShell() {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        XCTAssertTrue(
            ShellLayout.problems(layout.entries).isEmpty,
            "Shell registry has layout problems: \(ShellLayout.problems(layout.entries))"
        )

        // Expected tab, toolbar, header, and pushed registrations (zero orphaned screens).
        XCTAssertEqual(layout.tabs.map(\.id), ["home", "assets", "proposals", "apps", "more"])
        XCTAssertEqual(layout.toolbar.map(\.id), ["connect", "settings"])
        XCTAssertNotNil(layout.header)
        XCTAssertEqual(Set(layout.entries.map(\.id)), Set([
            "home",
            "assets",
            "proposals",
            "apps",
            "more",
            "create",
            "members",
            "limits",
            "activity",
            "send",
            "address-book",
            "squadrons",
            "connect",
            "settings",
            "notifications",
            "agents",
            "swap",
            "positions",
            "risk",
            "proposal/{multisig}/{index}",
            "proposal/{multisig}/{index}/sign/{action}",
        ]))

        // Every feature must have its expected glyph and navigation resolution.
        XCTAssertEqual(layout.entry("home")?.feature.glyph, .treasury)
        XCTAssertEqual(layout.entry("assets")?.feature.glyph, .assets)
        XCTAssertEqual(layout.entry("proposals")?.feature.glyph, .queue)
        XCTAssertEqual(layout.entry("apps")?.feature.glyph, .navigator)
        XCTAssertEqual(layout.entry("more")?.feature.glyph, .more)
        XCTAssertEqual(layout.entry("connect")?.feature.glyph, .wallet)
        XCTAssertEqual(layout.entry("settings")?.feature.glyph, .settings)

        let nav = ShellNavigator(layout: layout)
        XCTAssertEqual(nav.selectedTab, "home")

        nav.open("more")
        XCTAssertEqual(nav.selectedTab, "more")
        for destination in ["address-book", "members", "limits", "activity", "create", "notifications", "agents", "swap", "positions", "risk"] {
            nav.open(destination)
            XCTAssertEqual(nav.paths["more"]?.last?.pattern, destination)
            nav.back()
            XCTAssertEqual(nav.selectedTab, "more")
            XCTAssertTrue(nav.paths["more", default: []].isEmpty)
        }
        nav.open("apps")
        XCTAssertEqual(nav.selectedTab, "apps")
        nav.open("assets")
        XCTAssertEqual(nav.selectedTab, "assets")
        nav.open(SendFeature(), ["vault": "1", "mint": "SOL"])
        XCTAssertEqual(nav.paths["assets"]?.last?.pattern, "send")
        XCTAssertEqual(nav.paths["assets"]?.last?.args.optional("vault"), "1")
        nav.back()
        nav.open("address-book")
        XCTAssertEqual(nav.paths["assets"]?.last?.pattern, "address-book")
        nav.back()

        nav.open("proposals")
        XCTAssertEqual(nav.selectedTab, "proposals")

        nav.open("squadrons")
        XCTAssertEqual(nav.sheet?.pattern, "squadrons")
        nav.closeSheet()
        XCTAssertNil(nav.sheet)

        nav.open("connect")
        XCTAssertEqual(nav.paths["proposals"]?.last?.pattern, "connect")
        nav.back()

        nav.open("settings")
        XCTAssertEqual(nav.paths["proposals"]?.last?.pattern, "settings")
        nav.back()

        let multisig = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a"
        XCTAssertTrue(nav.openLink(URL(string: "opensquadron://s/\(multisig)/agents")!))
        XCTAssertEqual(nav.paths["more"]?.last?.args.values, ["multisig": multisig])
        nav.back()
        XCTAssertTrue(nav.openLink(URL(string: "opensquadron://s/\(multisig)/agents/runs/run-7")!))
        XCTAssertEqual(nav.selectedTab, "more")
        XCTAssertEqual(nav.paths["more"]?.last?.pattern, "agents")
        XCTAssertEqual(nav.paths["more"]?.last?.args["multisig"], multisig)
        XCTAssertEqual(nav.paths["more"]?.last?.args["runId"], "run-7")
        XCTAssertTrue(nav.openLink(URL(string: "opensquadron://s/\(multisig)/p/7")!))
        XCTAssertEqual(nav.selectedTab, "proposals")
        XCTAssertEqual(nav.paths["proposals"]?.last?.pattern, "proposal/{multisig}/{index}")
        XCTAssertEqual(nav.paths["proposals"]?.last?.args["index"], "7")

        nav.open("proposal/\(multisig)/6/sign/approve")
        XCTAssertEqual(nav.paths["proposals"]?.last?.pattern, "proposal/{multisig}/{index}/sign/{action}")
        XCTAssertEqual(nav.paths["proposals"]?.last?.args["action"], "approve")
    }

    @MainActor
    func testWalkthroughKeepsPartialJupiterCloseReadOnly() async throws {
        let store = ProposalsStore.debugDefault()
        XCTAssertEqual(store.proposal(index: "2")?.status, .cancelled)
        store.resetDebugFixtures(replayTransfer: true)
        let partial = try XCTUnwrap(store.proposal(index: "6"))
        let controller = store.makeSignController(for: ActiveSignRequest(proposal: partial, action: .approve))
        defer { controller.invalidate() }
        await controller.load()
        guard case .blocked(_, let reason) = controller.phase else {
            return XCTFail("A size-limited Jupiter close must be withheld.")
        }
        XCTAssertEqual(reason, .refused(JupiterPositionError.partial.localizedDescription))
        let transfer = try XCTUnwrap(store.proposal(index: "2"))
        XCTAssertEqual(transfer.status, .active)
        XCTAssertEqual(transfer.approved.count, 1)
        XCTAssertTrue(transfer.cancelled.isEmpty)
        XCTAssertEqual(transfer.actions.first?.kind, "transfer")
        store.resetDebugFixtures()
        XCTAssertEqual(store.proposal(index: "2")?.status, .cancelled)
    }

    @MainActor
    func testRealShellWalkthroughCaptures() async throws {
        let outputDir = ProcessInfo.processInfo.environment["IOS_WALKTHROUGH_DIR"].map {
            URL(fileURLWithPath: $0, isDirectory: true)
        }
        if let outputDir {
            try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
        }

        let size = CGSize(width: 393, height: 852)
        let realLayout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        let startLayout = ShellLayout(features: [], webHost: ShellRegistry.webHost)

        defer { ProposalsStore.shared.resetDebugFixtures() }
        for (mode, dark) in [("light", false), ("dark", true)] {
            ProposalsStore.shared.resetDebugFixtures(replayTransfer: true)
            let multisig = try XCTUnwrap(ProposalsStore.shared.snapshot?.multisig.value)
            let transfer = try XCTUnwrap(ProposalsStore.shared.proposal(index: "2"))

            // 1. Start surface (empty tab build)
            try await withWindow(size: size, dark: dark, root: ShellView(layout: startLayout)) { window in
                try await Task.sleep(nanoseconds: 250_000_000)
                try saveShot(window: window, name: "01-start-\(mode)", to: outputDir)
            }

            // 2-11. Full real shell walk-through
            let nav = ShellNavigator(layout: realLayout)
            let shell = ShellView(layout: realLayout, navigator: nav)
            try await withWindow(size: size, dark: dark, root: shell) { window in
                try await Task.sleep(nanoseconds: 400_000_000)

                // 04. Home tab (root)
                try saveShot(window: window, name: "04-home-\(mode)", to: outputDir)

                // 05. Assets tab (root)
                nav.open("assets")
                try await Task.sleep(nanoseconds: 500_000_000)
                try saveShot(window: window, name: "05-assets-\(mode)", to: outputDir)

                // 06. Proposals tab (root)
                nav.open("proposals")
                try await Task.sleep(nanoseconds: 500_000_000)
                try saveShot(window: window, name: "06-proposals-\(mode)", to: outputDir)

                // 03. Squadrons (system sheet from squadron header over Home)
                nav.open("home")
                try await Task.sleep(nanoseconds: 400_000_000)
                nav.open("squadrons")
                try await Task.sleep(nanoseconds: 750_000_000)
                try saveShot(window: window, name: "03-squadrons-\(mode)", to: outputDir)
                nav.closeSheet()
                try await Task.sleep(nanoseconds: 650_000_000)

                // 02. Connect (pushed from toolbar)
                nav.open("connect")
                try await Task.sleep(nanoseconds: 850_000_000)
                try saveShot(window: window, name: "02-connect-\(mode)", to: outputDir)
                nav.back()
                try await Task.sleep(nanoseconds: 850_000_000)

                // 11. Settings (pushed from toolbar)
                nav.open("settings")
                try await Task.sleep(nanoseconds: 850_000_000)
                try saveShot(window: window, name: "11-settings-\(mode)", to: outputDir)
                nav.back()
                try await Task.sleep(nanoseconds: 850_000_000)

                // 07. Proposal detail with warning (#7: unknown program danger flag + locked dock)
                nav.open("proposals")
                try await Task.sleep(nanoseconds: 400_000_000)
                nav.open("proposal/\(multisig)/7")
                try await Task.sleep(nanoseconds: 850_000_000)
                try saveShot(window: window, name: "07-proposal-detail-warning-\(mode)", to: outputDir)
                nav.back()
                try await Task.sleep(nanoseconds: 850_000_000)

                // 08. Open the S11 sheet for the invoice at its first vote.
                nav.open("proposal/\(multisig)/\(transfer.index.value)")
                try await Task.sleep(nanoseconds: 850_000_000)
                ProposalsStore.shared.debugHoldProgressOverride = nil
                ProposalsStore.shared.debugPresentedSignRequest = ActiveSignRequest(proposal: transfer, action: .approve)

                let controller = try await waitForSignControllerReady()
                try await Task.sleep(nanoseconds: 650_000_000)
                try saveShot(window: window, name: "08-sign-sheet-rest-\(mode)", to: outputDir)

                // 09. Sign sheet holding (real S11 sheet inside safeAreaInset mid-hold)
                ProposalsStore.shared.debugHoldProgressOverride = 0.5
                try await Task.sleep(nanoseconds: 400_000_000)
                try saveShot(window: window, name: "09-sign-sheet-holding-\(mode)", to: outputDir)

                // 10. Sign sheet done (complete real Ed25519 sign + verify + send -> Approved)
                // Keep the preview mounted until the real confirmation replaces
                // the footer. Clearing it before the await briefly mounts a new
                // idle DragGesture and discards it in the same update.
                await controller.confirmHold()
                guard case .done = controller.phase else {
                    XCTFail("Expected real S11 confirmHold to finish in .done for \(mode), got \(controller.phase)")
                    return
                }
                try await Task.sleep(nanoseconds: 500_000_000)
                try saveShot(window: window, name: "10-sign-sheet-done-\(mode)", to: outputDir)

                // Complete both transitions in the live window. SwiftUI's
                // sheet and pushed detail own separate gesture recognizers.
                ProposalsStore.shared.debugHoldProgressOverride = nil
                ProposalsStore.shared.debugPresentedSignRequest = nil
                for _ in 0..<60 {
                    try await Task.sleep(nanoseconds: 50_000_000)
                    if window.rootViewController?.presentedViewController == nil { break }
                }
                XCTAssertNil(window.rootViewController?.presentedViewController, mode)
                nav.back()
                try await Task.sleep(nanoseconds: 850_000_000)
                XCTAssertTrue(nav.paths["proposals"]?.isEmpty == true, mode)
            }
        }

    }

    @MainActor
    private func waitForSignControllerReady() async throws -> SignSessionController {
        for _ in 0..<60 {
            if let controller = ProposalsStore.shared.debugActiveSignController {
                switch controller.phase {
                case .ready: return controller
                case .blocked(_, let reason):
                    XCTFail("Invoice approval was withheld. \(reason)")
                    throw NSError(domain: "OpenSquadron.Walkthrough", code: 2)
                default: break
                }
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        let phaseDesc = ProposalsStore.shared.debugActiveSignController.map { String(describing: $0.phase) } ?? "nil"
        throw NSError(
            domain: "OpenSquadron.Walkthrough",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for S11 controller to reach ready phase (current: \(phaseDesc))"]
        )
    }

    @MainActor
    private func withWindow<V: View>(
        size: CGSize,
        dark: Bool,
        root: V,
        body: (UIWindow) async throws -> Void
    ) async throws {
        let wrapped = root
            .environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.kitNarrow, size.width <= 375)

        let host = UIHostingController(rootView: wrapped)
        host.overrideUserInterfaceStyle = dark ? .dark : .light
        host.view.backgroundColor = dark ? .black : .systemBackground

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let previous = scene?.windows.first(where: \.isKeyWindow)
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: size))
        window.overrideUserInterfaceStyle = dark ? .dark : .light
        window.backgroundColor = dark ? .black : .systemBackground
        window.frame = CGRect(origin: .zero, size: size)
        window.rootViewController = host
        window.makeKeyAndVisible()

        defer {
            window.endEditing(true)
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
        }

        try await body(window)
    }

    @MainActor
    private func saveShot(window: UIWindow, name: String, to folder: URL?) throws {
        window.setNeedsLayout()
        window.layoutIfNeeded()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(size: window.bounds.size, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        XCTAssertEqual(image.size.width, window.bounds.size.width, accuracy: 1, name)
        XCTAssertEqual(image.size.height, window.bounds.size.height, accuracy: 1, name)
        if let folder, let png = image.pngData() {
            try png.write(to: folder.appendingPathComponent("\(name).png"))
        }
    }
}
