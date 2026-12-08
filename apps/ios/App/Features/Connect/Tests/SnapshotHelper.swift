@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

/// Shared simulator snapshot and ephemeral-defaults helpers for I-05 screen tests.
enum I05TestHelper {
    static func makeEphemeralDefaults(name: String = UUID().uuidString) -> UserDefaults {
        let suite = "com.opensquadron.tests.\(name)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    static var renderDirectory: URL? {
        ProcessInfo.processInfo.environment["I05_RENDER_DIR"].map {
            URL(fileURLWithPath: $0, isDirectory: true)
        }
    }

    @MainActor
    @discardableResult
    static func capture<V: View>(
        _ view: V,
        name: String,
        width: CGFloat = 393,
        height: CGFloat = 852,
        dark: Bool = false,
        typeSize: DynamicTypeSize = .large
    ) throws -> UIImage {
        let narrow = width <= 375
        let wrapped = view
            .environment(\.kitNarrow, narrow)
            .environment(\.dynamicTypeSize, typeSize)
            .environment(\.colorScheme, dark ? .dark : .light)

        let host = UIHostingController(rootView: wrapped)
        host.overrideUserInterfaceStyle = dark ? .dark : .light
        host.view.backgroundColor = dark ? .black : .systemBackground

        let targetSize = CGSize(width: width, height: height)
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

        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.12))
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

        XCTAssertEqual(image.size.width, width, accuracy: 1, name)
        XCTAssertEqual(image.size.height, height, accuracy: 1, name)
        let png = try XCTUnwrap(image.pngData(), "PNG data for \(name)")
        XCTAssertGreaterThan(png.count, 512, "Non-empty render for \(name)")

        if let folder = renderDirectory {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try png.write(to: folder.appendingPathComponent("\(name).png"))
        }
        return image
    }
}
