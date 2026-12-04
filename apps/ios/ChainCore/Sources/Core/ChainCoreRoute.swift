import Foundation

/// Execution route selected by gate `proof/gates/js0.json`.
public enum ChainCoreRoute: String, Sendable, Equatable, Codable {
    case embeddedJavaScriptCore = "embedded-javascriptcore"
    case nativeSwift = "native-swift"

    /// Active route compiled into this package based on the passing G-JS0 gate.
    public static let active: ChainCoreRoute = .embeddedJavaScriptCore
}

/// Parsed decision record from `proof/gates/js0.json`.
public struct GateDecision: Sendable, Equatable, Codable {
    public struct BundleInfo: Sendable, Equatable, Codable {
        public let bytes: Int
        public let sha256: String

        public init(bytes: Int, sha256: String) {
            self.bytes = bytes
            self.sha256 = sha256
        }
    }

    public struct ManifestInfo: Sendable, Equatable, Codable {
        public let path: String
        public let sha256: String

        public init(path: String, sha256: String) {
            self.path = path
            self.sha256 = sha256
        }
    }

    public let gate: String
    public let status: String
    public let route: String
    public let total: Int
    public let passed: Int
    public let bundle: BundleInfo?
    public let vectorManifest: ManifestInfo?

    public init(
        gate: String,
        status: String,
        route: String,
        total: Int,
        passed: Int,
        bundle: BundleInfo? = nil,
        vectorManifest: ManifestInfo? = nil
    ) {
        self.gate = gate
        self.status = status
        self.route = route
        self.total = total
        self.passed = passed
        self.bundle = bundle
        self.vectorManifest = vectorManifest
    }

    /// Embedded JavaScriptCore is chosen only when G-JS0 records an unambiguous pass
    /// across all cases; every other state falls back to native Swift.
    public var selectedRoute: ChainCoreRoute {
        if gate == "G-JS0",
           status == "pass",
           route == ChainCoreRoute.embeddedJavaScriptCore.rawValue,
           total > 0,
           passed == total
        {
            return .embeddedJavaScriptCore
        }
        return .nativeSwift
    }

    public static func read(from fileURL: URL) throws -> GateDecision {
        let data = try Data(contentsOf: fileURL)
        return try JSONDecoder().decode(GateDecision.self, from: data)
    }

    public static func read(repositoryRoot: URL) throws -> GateDecision {
        let gateFile = repositoryRoot.appendingPathComponent("proof/gates/js0.json")
        return try read(from: gateFile)
    }
}
