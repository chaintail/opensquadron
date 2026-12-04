@testable import OpenSquadron
import SwiftUI
import XCTest

/// Renders the kit gallery at the iPhone frames of docs/design/screens/cut23/README.md (393 and
/// 375 pt wide) and at xxxLarge type, as PNG files in the folder named by `KIT_RENDER_DIR`.
/// Without that variable it only checks that every frame renders.
final class KitRenderTests: XCTestCase {
    @MainActor
    func testKitRenders() throws {
        let folder = ProcessInfo.processInfo.environment["KIT_RENDER_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        let frames: [(name: String, width: CGFloat, narrow: Bool, size: DynamicTypeSize)] = [
            ("kit-i393-day", 393, false, .large),
            ("kit-i375-day", 375, true, .large),
            ("kit-i393-day-xxxl", 393, false, .xxxLarge),
        ]
        for frame in frames {
            let view = KitGalleryContent()
                .environment(\.kitNarrow, frame.narrow)
                .environment(\.dynamicTypeSize, frame.size)
                .frame(width: frame.width)
                .fixedSize(horizontal: false, vertical: true)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.uiImage, frame.name)
            XCTAssertEqual(image.size.width, frame.width, accuracy: 0.5)
            if let folder, let png = image.pngData() {
                try png.write(to: folder.appendingPathComponent("\(frame.name).png"))
            }
        }
    }
}
