@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

private struct RenderTabFeature: Feature {
    let route: String
    let title: String
    let order: Int
    let screenId: String
    let glyph: KitGlyph?
    var placement: Placement { .tab }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        List {
            Section("Overview") {
                MoneyDisplay("4210000.53", rounding: .halfEven)
                LabeledContent("Vault 0") {
                    MoneyText("3840120.00", rounding: .halfEven)
                }
                LabeledContent("Daily change") {
                    MoneyText("1420.50", rounding: .halfEven, signed: true)
                }
            }
            Section("Needs approval") {
                FlightStrip(
                    state: .you, index: "#3", kind: "Hedge", vault: "Vault 0", age: "4 min",
                    title: "Open a 1.2 SOL short on Jupiter at 2x", amount: "$163.20",
                    checks: [StripCheck("Known program"), StripCheck("Price \u{2212}0.4%", tone: .review)]
                ) {
                    Formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
                }
                FlightStrip(
                    state: .ready, index: "#2", kind: "Send", agent: "Planner", age: "1 h",
                    title: "Send 25 USDC to the rent collector", amount: "$25.00"
                ) {
                    CountdownChip(executableAt: KitGallery.now + 42_000, now: KitGallery.now)
                }
            }
        }
        .listStyle(.insetGrouped)
    }
}

private struct RenderToolbarFeature: Feature {
    var route: String { "settings" }
    var title: String { "Settings" }
    var placement: Placement { .toolbar }
    var screenId: String { "s02" }
    var glyph: KitGlyph? { .more }
    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View { EmptyView() }
}

/// Renders the shell screens and kit gallery in Light and Dark inside a live simulator window
/// when `KIT_RENDER_DIR` is set, verifying both stock UIKit-backed and pure SwiftUI controls.
final class KitRenderTests: XCTestCase {
    @MainActor
    func testKitAndShellRenders() throws {
        let folder = ProcessInfo.processInfo.environment["KIT_RENDER_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

        let shellLayout = ShellLayout(
            features: [
                RenderTabFeature(route: "treasury", title: "Treasury", order: 0, screenId: "s05", glyph: .treasury),
                RenderTabFeature(route: "proposals", title: "Proposals", order: 1, screenId: "s09", glyph: .queue),
                RenderTabFeature(route: "squad", title: "Squad", order: 2, screenId: "s11", glyph: .squad),
                RenderToolbarFeature(),
            ],
            webHost: "app.opensquadron.com"
        )

        // Viewport renders (iPhone 393 x 852) in light and dark
        let viewportSpecs: [(String, Bool, AnyView)] = [
            ("shell-start-light", false, AnyView(StartSurface())),
            ("shell-start-dark", true, AnyView(StartSurface())),
            ("shell-tabs-light", false, AnyView(ShellView(layout: shellLayout))),
            ("shell-tabs-dark", true, AnyView(ShellView(layout: shellLayout))),
            ("kit-list-light", false, AnyView(KitGallery())),
            ("kit-list-dark", true, AnyView(KitGallery())),
        ]
        for (name, dark, view) in viewportSpecs {
            let image = try snapshot(view: view, width: 393, fixedHeight: 852, dark: dark, narrow: false, typeSize: .large)
            XCTAssertEqual(image.size.width, 393, accuracy: 1, name)
            XCTAssertEqual(image.size.height, 852, accuracy: 1, name)
            try save(image, name: name, to: folder)
        }

        // Full-height KitGalleryContent renders in light, dark, narrow (375) and xxxLarge,
        // rendered in two halves and stitched so tall Dynamic Type frames never hit the UIKit
        // drawHierarchy backing-store height cap.
        let fullSpecs: [(String, CGFloat, Bool, Bool, DynamicTypeSize)] = [
            ("kit-gallery-light", 393, false, false, .large),
            ("kit-gallery-dark", 393, true, false, .large),
            ("kit-gallery-narrow-light", 375, false, true, .large),
            ("kit-gallery-xxxl-light", 393, false, false, .xxxLarge),
        ]
        for (name, width, dark, narrow, typeSize) in fullSpecs {
            let upper = AnyView(
                KitGalleryUpper()
                    .padding(.horizontal, 16)
                    .padding(.top, 20)
                    .padding(.bottom, 12)
                    .background(Color(.systemGroupedBackground))
            )
            let lower = AnyView(
                KitGalleryLower()
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 20)
                    .background(Color(.systemGroupedBackground))
            )
            let topImg = try snapshot(view: upper, width: width, fixedHeight: nil, dark: dark, narrow: narrow, typeSize: typeSize)
            let botImg = try snapshot(view: lower, width: width, fixedHeight: nil, dark: dark, narrow: narrow, typeSize: typeSize)
            let image = stitchVertically(topImg, botImg)
            XCTAssertEqual(image.size.width, width, accuracy: 1, name)
            XCTAssertGreaterThan(image.size.height, 400, name)
            try save(image, name: name, to: folder)
        }
    }

    private func stitchVertically(_ top: UIImage, _ bottom: UIImage) -> UIImage {
        let size = CGSize(width: max(top.size.width, bottom.size.width), height: top.size.height + bottom.size.height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = top.scale
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            top.draw(in: CGRect(origin: .zero, size: top.size))
            bottom.draw(in: CGRect(origin: CGPoint(x: 0, y: top.size.height), size: bottom.size))
        }
    }

    @MainActor
    private func snapshot(
        view: AnyView,
        width: CGFloat,
        fixedHeight: CGFloat?,
        dark: Bool,
        narrow: Bool,
        typeSize: DynamicTypeSize
    ) throws -> UIImage {
        let wrapped = view
            .environment(\.kitNarrow, narrow)
            .environment(\.dynamicTypeSize, typeSize)
            .environment(\.colorScheme, dark ? .dark : .light)

        let host = UIHostingController(rootView: wrapped)
        host.overrideUserInterfaceStyle = dark ? .dark : .light
        host.view.backgroundColor = dark ? .black : .systemBackground

        let targetSize: CGSize
        if let fixedHeight {
            targetSize = CGSize(width: width, height: fixedHeight)
        } else {
            let fitted = host.sizeThatFits(in: CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
            targetSize = CGSize(width: width, height: max(100, ceil(fitted.height)))
        }

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window: UIWindow
        if let scene {
            window = UIWindow(windowScene: scene)
        } else {
            window = UIWindow(frame: CGRect(origin: .zero, size: targetSize))
        }
        window.overrideUserInterfaceStyle = dark ? .dark : .light
        window.backgroundColor = dark ? .black : .systemBackground
        window.frame = CGRect(origin: .zero, size: targetSize)
        window.clipsToBounds = false

        let container = UIViewController()
        container.overrideUserInterfaceStyle = dark ? .dark : .light
        container.view.backgroundColor = dark ? .black : .systemBackground
        container.view.frame = CGRect(origin: .zero, size: targetSize)
        container.addChild(host)
        container.view.addSubview(host.view)
        host.view.frame = CGRect(origin: .zero, size: targetSize)
        host.didMove(toParent: container)

        window.rootViewController = container
        window.makeKeyAndVisible()

        // Let SwiftUI and UIKit complete layout and appearance propagation.
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        host.view.layoutIfNeeded()

        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let image = renderer.image { _ in
            host.view.drawHierarchy(in: CGRect(origin: .zero, size: targetSize), afterScreenUpdates: true)
        }

        host.willMove(toParent: nil)
        host.view.removeFromSuperview()
        host.removeFromParent()
        window.isHidden = true
        window.rootViewController = nil
        return image
    }

    private func save(_ image: UIImage, name: String, to folder: URL?) throws {
        guard let folder, let png = image.pngData() else { return }
        try png.write(to: folder.appendingPathComponent("\(name).png"))
    }
}
