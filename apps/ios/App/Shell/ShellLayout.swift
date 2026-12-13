import SwiftUI

/// A feature with its route as identity, so lists of them can be diffed.
public struct ShellEntry: Identifiable {
    public let feature: any Feature
    public var id: String { feature.route }

    public init(_ feature: any Feature) {
        self.feature = feature
    }
}

/// A screen to show: the feature's route pattern and its arguments.
public struct ShellRoute: Hashable, Identifiable {
    public let pattern: String
    public let args: RouteArgs
    public var id: String { ShellRoutes.fill(pattern, args.values) ?? pattern }

    public init(pattern: String, args: RouteArgs = .none) {
        self.pattern = pattern
        self.args = args
    }
}

/// The features sorted into the places the shell shows them. Rules are checked once at start-up;
/// a broken rule stops the app with the reason, so the first run after a mistake names it.
public struct ShellLayout {
    public let entries: [ShellEntry]
    public let tabs: [ShellEntry]
    public let toolbar: [ShellEntry]
    public let header: (any SquadronHeader)?
    public let webHost: String
    private let byRoute: [String: ShellEntry]

    public init(features: [any Feature], webHost: String) {
        let entries = features.map(ShellEntry.init)
        let sorted: (Placement) -> [ShellEntry] = { placement in
            entries
                .filter { $0.feature.placement == placement }
                .sorted { ($0.feature.order, $0.id) < ($1.feature.order, $1.id) }
        }
        self.entries = entries
        tabs = sorted(.tab)
        toolbar = sorted(.toolbar)
        header = features.lazy.compactMap { $0 as? any SquadronHeader }.first
        self.webHost = webHost
        var byRoute: [String: ShellEntry] = [:]
        for entry in entries {
            precondition(byRoute[entry.id] == nil, "Two features share the route \(entry.id)")
            byRoute[entry.id] = entry
        }
        self.byRoute = byRoute
        for problem in ShellLayout.problems(entries) {
            preconditionFailure(problem)
        }
    }

    /// Rule breaks in a feature list, one line each. Empty when the list is sound.
    public static func problems(_ entries: [ShellEntry]) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        for entry in entries {
            let f = entry.feature
            if !seen.insert(f.route).inserted { out.append("Two features share the route \(f.route)") }
            if f.placement != .pushed && !ShellRoutes.argumentNames(f.route).isEmpty {
                out.append("\(f.route): tab, toolbar and sheet routes take no arguments")
            }
            if f.placement == .toolbar && f.glyph == nil {
                out.append("\(f.route): a toolbar feature needs a glyph")
            }
            for link in f.links {
                if !link.hasPrefix("/") { out.append("\(f.route): link \(link) must start with /") }
                let required = Set(ShellRoutes.argumentNames(f.route))
                let allowed = f.placement == .pushed ? required.union(f.optionalLinkArguments) : required
                let names = ShellRoutes.argumentNames(link)
                let supplied = Set(names)
                if names.count != supplied.count || !required.isSubset(of: supplied) || !supplied.isSubset(of: allowed) {
                    out.append("\(f.route): link \(link) must name the route's arguments")
                }
            }
            if let home = f.homeTab, !entries.contains(where: { $0.id == home && $0.feature.placement == .tab }) {
                out.append("\(f.route): home tab \(home) is not a tab")
            }
        }
        return out
    }

    public func entry(_ pattern: String) -> ShellEntry? {
        byRoute[pattern]
    }

    /// The feature and arguments behind a filled route ("proposal/A/3") or a pattern.
    public func resolve(_ path: String) -> ShellRoute? {
        if byRoute[path] != nil { return ShellRoute(pattern: path) }
        for entry in entries {
            if let values = ShellRoutes.match(entry.id, path) {
                return ShellRoute(pattern: entry.id, args: RouteArgs(values))
            }
        }
        return nil
    }

    /// The screen a link opens, or nil when no feature lists the link.
    public func resolve(link url: URL) -> ShellRoute? {
        guard let path = ShellRoutes.linkPath(url, webHost: webHost) else { return nil }
        for entry in entries {
            for link in entry.feature.links {
                if let values = ShellRoutes.match(link, path),
                   let args = entry.feature.linkArguments(url, matching: values) {
                    return ShellRoute(pattern: entry.id, args: args)
                }
            }
        }
        return nil
    }
}
