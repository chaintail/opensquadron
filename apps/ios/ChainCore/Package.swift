// swift-tools-version: 5.9
import Foundation
import PackageDescription

let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let areas = ["Rpc", "Accounts", "Tx", "Core", "Decode", "Model"]

func swiftFiles(in path: String) -> [String] {
    let directory = root.appendingPathComponent(path).path
    let entries = FileManager.default.enumerator(atPath: directory)
    return (entries?.allObjects as? [String] ?? [])
        .filter { $0.hasSuffix(".swift") }.sorted()
}

// Area owners can add Sources/<Area>/Tests without editing this manifest.
let areaTests = areas.filter { !swiftFiles(in: "Sources/\($0)/Tests").isEmpty }
let supportTests: [Target] = swiftFiles(in: "Tests/Support/Tests").isEmpty
    ? []
    : [
        .testTarget(
            name: "ChainCoreTests", dependencies: ["ChainCore", "ChainCoreTestSupport"],
            path: "Tests/Support/Tests"
        ),
    ]
let sourceFiles = swiftFiles(in: "Sources").filter {
    !$0.split(separator: "/").contains("Tests")
}
let core: Target = sourceFiles.isEmpty
    ? .target(name: "ChainCore", path: "Tests/Support/Scaffold")
    : .target(
        name: "ChainCore", path: "Sources",
        exclude: areaTests.map { "\($0)/Tests" }, sources: sourceFiles
    )

let package = Package(
    name: "ChainCore",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "ChainCore", targets: ["ChainCore"])],
    dependencies: [],
    targets: [
        core,
        // This helper is reachable only from tests, never from the app product.
        .target(name: "ChainCoreTestSupport", path: "Tests/Support/Helpers"),
    ] + supportTests + areaTests.map { area in
        .testTarget(
            name: "ChainCore\(area)Tests", dependencies: ["ChainCore", "ChainCoreTestSupport"],
            path: "Sources/\(area)/Tests"
        )
    }
)
