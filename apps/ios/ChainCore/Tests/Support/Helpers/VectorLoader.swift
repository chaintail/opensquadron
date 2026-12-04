import Foundation

/// Reads committed oracle bytes directly from the checkout, only in tests.
/// Callers supply Decodable types; exact decimal strings remain strings.
public struct VectorLoader {
    public enum LoadError: Error {
        case repositoryNotFound
        case invalidPath(String)
    }

    public let vectorRoot: URL

    public init(repositoryRoot: URL? = nil) throws {
        let repository = try repositoryRoot ?? Self.findRepositoryRoot()
        vectorRoot = repository.appendingPathComponent("packages/vectors/out", isDirectory: true)
            .standardizedFileURL.resolvingSymlinksInPath()
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: vectorRoot.path, isDirectory: &isDirectory),
              isDirectory.boolValue else {
            throw LoadError.repositoryNotFound
        }
    }

    public func data(_ relativePath: String) throws -> Data {
        let components = relativePath.split(separator: "/", omittingEmptySubsequences: false)
        guard !relativePath.hasPrefix("/"), !relativePath.contains("\\"),
              relativePath.hasSuffix(".json"),
              components.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
            throw LoadError.invalidPath(relativePath)
        }
        let file = vectorRoot.appendingPathComponent(relativePath)
            .standardizedFileURL.resolvingSymlinksInPath()
        guard file.path.hasPrefix(vectorRoot.path + "/") else {
            throw LoadError.invalidPath(relativePath)
        }
        return try Data(contentsOf: file)
    }

    public func decode<T: Decodable>(_ relativePath: String, as type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: data(relativePath))
    }

    private static func findRepositoryRoot() throws -> URL {
        if let path = ProcessInfo.processInfo.environment["OPENSQUADRON_REPO_ROOT"] {
            guard !path.isEmpty, path.hasPrefix("/") else {
                throw LoadError.repositoryNotFound
            }
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        // #filePath anchors direct `swift test` runs independently of cwd.
        var candidate = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while candidate.path != "/" {
            if FileManager.default.fileExists(
                atPath: candidate.appendingPathComponent("packages/vectors/out").path
            ) {
                return candidate
            }
            candidate.deleteLastPathComponent()
        }
        throw LoadError.repositoryNotFound
    }
}
