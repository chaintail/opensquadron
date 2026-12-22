import SwiftUI

/// Where a screen sits in the shell.
public enum Placement: Sendable {
    /// A tab of the tab bar, ordered by `order`.
    case tab
    /// A trailing button in the navigation bar of every tab's first screen (needs a `glyph`);
    /// opens as a pushed screen on the current tab.
    case toolbar
    /// Presented as a system sheet over the tabs (S03 from the squadron name).
    case sheet
    /// Opened by another screen or by a link; never listed.
    case pushed
}

/// One screen. Every `App/Features/<Name>/<Name>Feature.swift` declares one type named `<Name>Feature`
/// conforming to this, with an `init()` that takes no arguments. The registry generated from the
/// folder list (`App/Shell/Scripts/registry.py`) lists them and the shell builds tabs, toolbar
/// buttons, sheets, pushes and links from that list, so adding a folder adds the screen.
public protocol Feature {
    associatedtype Screen: View

    /// Route, arguments in braces: `"home"`, `"proposal/{multisig}/{index}"`. Tab, toolbar and
    /// sheet routes take no arguments.
    var route: String { get }

    /// Tab label, toolbar button name and pushed screen title, sentence case.
    var title: String { get }

    var placement: Placement { get }

    /// Position among screens of the same placement; lower comes first.
    var order: Int { get }

    /// Screen id from the screen spec, the root's accessibility identifier: `"s05"`.
    var screenId: String { get }

    /// Tab or toolbar glyph from the kit.
    var glyph: KitGlyph? { get }

    /// Link paths that open this screen, with the route's argument names in braces:
    /// `"/s/{multisig}/p/{index}"`. Each opens as `opensquadron://s/...` and as
    /// `https://<web host>/s/...`.
    var links: [String] { get }

    /// A pushed screen may accept additional, explicitly named context from a
    /// link while remaining reachable without that context from local navigation.
    /// Every argument in the route continues to be required on every link.
    var optionalLinkArguments: Set<String> { get }

    /// Validate the original URL before converting external arguments into a screen.
    func linkArguments(_ url: URL, matching values: [String: String]) -> RouteArgs?

    /// The tab whose stack a link to this screen opens in (S10 opens in Proposals). Nil keeps the
    /// current tab.
    var homeTab: String? { get }

    /// Title in the navigation bar of a pushed screen; `title` by default.
    func barTitle(_ args: RouteArgs) -> String

    @ViewBuilder func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> Screen
}

public extension Feature {
    var order: Int { 0 }
    var glyph: KitGlyph? { nil }
    var links: [String] { [] }
    var optionalLinkArguments: Set<String> { [] }
    func linkArguments(_ url: URL, matching values: [String: String]) -> RouteArgs? {
        RouteArgs(values)
    }
    var homeTab: String? { nil }

    func barTitle(_ args: RouteArgs) -> String { title }

    /// The screen behind the shell's one view type.
    func anyScreen(_ args: RouteArgs, _ nav: ShellNavigator) -> AnyView {
        AnyView(screen(args, nav))
    }
}

/// A feature that also conforms to this gives the navigation bar title of the tabs' first screens:
/// the squadron name and its threshold ("2 of 2"), opening the squadron list on tap. Without one
/// the bar shows the mark and the word mark.
public protocol SquadronHeader {
    associatedtype Header: View

    @ViewBuilder func header(_ nav: ShellNavigator) -> Header
}

public extension SquadronHeader {
    func anyHeader(_ nav: ShellNavigator) -> AnyView {
        AnyView(header(nav))
    }
}

/// Route arguments of the current screen, already decoded.
public struct RouteArgs: Hashable, Sendable {
    public let values: [String: String]
    /// Distinguishes a new external review from an existing on-screen review of the same index.
    public let reviewID: UUID?

    public init(_ values: [String: String] = [:], reviewID: UUID? = nil) {
        self.values = values
        self.reviewID = reviewID
    }

    /// The argument's value. A route always fills every argument it names; a name the route does
    /// not have returns an empty string.
    public subscript(_ name: String) -> String {
        values[name] ?? ""
    }

    public func optional(_ name: String) -> String? {
        values[name]
    }

    public static let none = RouteArgs()
}

/// Counts on the tabs. The data behind a tab sets its count; zero hides the badge.
public final class ShellBadges: ObservableObject {
    @Published public private(set) var counts: [String: Int] = [:]

    public init() {}

    public func set(_ route: String, _ count: Int) {
        if counts[route] != count { counts[route] = count }
    }

    public func count(_ route: String) -> Int {
        counts[route] ?? 0
    }
}
