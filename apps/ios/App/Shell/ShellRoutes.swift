import Foundation

/// Route and link patterns: `"proposal/{multisig}/{index}"`, `"/s/{multisig}/p/{index}"`.
public enum ShellRoutes {
    /// Link scheme of the plan's section 4.5: `opensquadron://s/<multisig>/p/<index>`.
    public static let appScheme = "opensquadron"

    /// Names of the arguments in a pattern, in order.
    public static func argumentNames(_ pattern: String) -> [String] {
        segments(pattern).compactMap(argument)
    }

    /// The pattern with every argument filled in and percent-encoded, or nil when one is missing.
    public static func fill(_ pattern: String, _ values: [String: String]) -> String? {
        var out: [String] = []
        for segment in segments(pattern) {
            if let name = argument(segment) {
                guard let value = values[name], !value.isEmpty,
                      let encoded = value.addingPercentEncoding(withAllowedCharacters: segmentCharacters)
                else { return nil }
                out.append(encoded)
            } else {
                out.append(segment)
            }
        }
        return (pattern.hasPrefix("/") ? "/" : "") + out.joined(separator: "/")
    }

    /// The arguments of `path` when it has the pattern's shape, decoded; nil otherwise.
    public static func match(_ pattern: String, _ path: String) -> [String: String]? {
        let want = segments(pattern)
        let have = segments(path)
        guard want.count == have.count else { return nil }
        var values: [String: String] = [:]
        for (w, h) in zip(want, have) {
            if let name = argument(w) {
                guard let decoded = h.removingPercentEncoding, !decoded.isEmpty else { return nil }
                values[name] = decoded
            } else if w != h {
                return nil
            }
        }
        return values
    }

    /// The path of a link in either form, `opensquadron://s/A/p/3` or `https://<web host>/s/A/p/3`:
    /// `"/s/A/p/3"`. Nil for any other scheme or host.
    public static func linkPath(_ url: URL, webHost: String) -> String? {
        guard let scheme = url.scheme?.lowercased() else { return nil }
        if scheme == appScheme {
            let host = url.host ?? ""
            let rest = url.path
            let path = "/" + ([host] + segments(rest)).filter { !$0.isEmpty }.joined(separator: "/")
            return path == "/" ? nil : path
        }
        if scheme == "https", url.host?.lowercased() == webHost.lowercased() {
            return url.path.isEmpty ? nil : url.path
        }
        return nil
    }

    private static let segmentCharacters: CharacterSet = {
        var set = CharacterSet.urlPathAllowed
        set.remove(charactersIn: "/")
        return set
    }()

    static func segments(_ s: String) -> [String] {
        s.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
    }

    static func argument(_ segment: String) -> String? {
        guard segment.count > 2, segment.hasPrefix("{"), segment.hasSuffix("}") else { return nil }
        return String(segment.dropFirst().dropLast())
    }
}
