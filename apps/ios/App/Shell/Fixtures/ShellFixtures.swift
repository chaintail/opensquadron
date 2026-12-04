#if DEBUG
import Foundation

/// Debug builds only: the contract fixtures (packages/contracts/fixtures, copied into the bundle's
/// `fixtures` folder by the Debug build) and the server answers made from them, on the same base
/// URL as the Android debug build's fixture server. The Release build carries neither this code
/// nor the files; the project's post-build step fails a Release bundle that has them.
public enum ShellFixtures {
    /// Base URL a debug data provider uses to read the fixture answers.
    public static let baseURL = URL(string: "http://127.0.0.1:8790")!

    static var root: URL? {
        Bundle.main.url(forResource: "fixtures", withExtension: nil)
    }

    /// A fixture file as it stands: `data("core", "proposals.json")`.
    public static func data(_ set: String, _ file: String) -> Data? {
        guard FixtureRoutes.safe(set), FixtureRoutes.safe(file), let root else { return nil }
        return try? Data(contentsOf: root.appendingPathComponent(set).appendingPathComponent(file))
    }

    /// Answers requests to `baseURL` from `URLSession.shared` and sessions made with
    /// `sessionConfiguration()`.
    public static func install() {
        URLProtocol.registerClass(FixtureURLProtocol.self)
    }

    public static func sessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FixtureURLProtocol.self] + (configuration.protocolClasses ?? [])
        return configuration
    }
}

/// Maps server API paths to the contract fixtures, as the Android debug build does
/// (apps/android/app/src/debug/kotlin/opensquadron/fixture/FixtureRoutes.kt). Only paths whose
/// response body is a fixture file as it stands are answered; every other path is a 404 with an
/// `ApiError` body.
///
/// - `GET /v1/health`: `HealthResponse` with the fixture snapshot's slot.
/// - `GET /v1/squadrons/<fixture multisig>/positions`: `core/positions.json`.
/// - `GET /v1/squadrons/<fixture multisig>/health`: `core/findings.json`.
/// - `GET /fixtures/<set>/<file>.json`: the raw fixture file.
enum FixtureRoutes {
    struct Answer {
        let status: Int
        let body: Data
    }

    static func safe(_ segment: String) -> Bool {
        !segment.isEmpty && segment != "." && segment != ".." &&
            segment.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "." }
    }

    static func respond(_ path: String, read: (String, String) -> Data?) -> Answer {
        let segments = path.split(separator: "/").map(String.init)
        if path == "/v1/health" { return health(read) }
        if segments.count == 4, segments[0] == "v1", segments[1] == "squadrons" {
            return squadron(segments[2], segments[3], read)
        }
        if segments.count == 3, segments[0] == "fixtures", segments.allSatisfy(safe) {
            return read(segments[1], segments[2]).map { Answer(status: 200, body: $0) } ?? notFound(path)
        }
        return notFound(path)
    }

    private static func snapshot(_ read: (String, String) -> Data?) -> [String: Any]? {
        guard let data = read("core", "snapshot.json") else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private static func health(_ read: (String, String) -> Data?) -> Answer {
        guard let snap = snapshot(read), let slot = snap["slot"] else { return notFound("/v1/health") }
        let body: [String: Any] = ["version": "fixtures", "slot": slot, "providers": [Any]()]
        return Answer(status: 200, body: (try? JSONSerialization.data(withJSONObject: body)) ?? Data())
    }

    private static func squadron(_ address: String, _ view: String, _ read: (String, String) -> Data?) -> Answer {
        guard let multisig = snapshot(read)?["multisig"] as? String, address == multisig else {
            return error(404, "unknown_squadron", "No fixture for squadron \(address)")
        }
        let file: String
        switch view {
        case "positions": file = "positions.json"
        case "health": file = "findings.json"
        default: return notFound("/v1/squadrons/\(address)/\(view)")
        }
        return read("core", file).map { Answer(status: 200, body: $0) } ?? notFound(file)
    }

    private static func notFound(_ path: String) -> Answer {
        error(404, "not_found", "No fixture for \(path)")
    }

    private static func error(_ status: Int, _ code: String, _ message: String) -> Answer {
        let body: [String: Any] = ["error": ["code": code, "message": message]]
        return Answer(status: status, body: (try? JSONSerialization.data(withJSONObject: body)) ?? Data())
    }
}

final class FixtureURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        guard let url = request.url else { return false }
        return url.host == ShellFixtures.baseURL.host && url.port == ShellFixtures.baseURL.port
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = request.url else { return }
        let answer = FixtureRoutes.respond(url.path) { ShellFixtures.data($0, $1) }
        let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])
        if let response {
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        }
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
#endif
