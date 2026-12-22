import SwiftUI

/// Navigation for screens: open a route, go back, close a sheet. Each tab keeps its own stack and
/// finds it again when chosen.
public final class ShellNavigator: ObservableObject {
    public let layout: ShellLayout
    @Published public var selectedTab: String
    @Published public var paths: [String: [ShellRoute]] = [:]
    @Published public var sheet: ShellRoute?
    private var pendingLink: ShellRoute?

    public init(layout: ShellLayout) {
        self.layout = layout
        selectedTab = layout.tabs.first?.id ?? ""
    }

    /// Opens a filled route ("proposal/A/3") or a route without arguments ("settings"). A tab is
    /// selected; a sheet is presented; anything else is pushed on the current tab.
    public func open(_ route: String) {
        guard let target = layout.resolve(route) else { return }
        show(target, inTab: nil)
    }

    /// Opens a feature's screen with its arguments filled in.
    public func open<F: Feature>(_ feature: F, _ values: [String: String] = [:]) {
        show(ShellRoute(pattern: feature.route, args: RouteArgs(values)), inTab: nil)
    }

    /// Goes back one screen: closes the sheet if one is up, otherwise pops the current tab.
    public func back() {
        if sheet != nil {
            sheet = nil
            return
        }
        if var stack = paths[selectedTab], !stack.isEmpty {
            stack.removeLast()
            paths[selectedTab] = stack
        }
    }

    public func closeSheet() {
        sheet = nil
    }

    /// A link from outside (`opensquadron://`, the web host, a push): its screen opens in its home
    /// tab with that tab's stack reset under it, so back leads to the tab's first screen.
    @discardableResult
    public func openLink(_ url: URL, foreground: Bool = true) -> Bool {
        guard let target = layout.resolve(link: url) else { return false }
        pendingLink = target
        resumeLink(foreground: foreground)
        return true
    }

    /// Only retain validated navigation, never the wallet URL. Cold launches and
    /// locked phones wait here until the active, unlocked foreground.
    func resumeLink(foreground: Bool) {
        guard foreground, let target = pendingLink else { return }
        pendingLink = nil
        let home = layout.entry(target.pattern)?.feature.homeTab
        show(target, inTab: home, resetStack: true)
    }

    func show(_ target: ShellRoute, inTab home: String?, resetStack: Bool = false) {
        guard let entry = layout.entry(target.pattern) else { return }
        switch entry.feature.placement {
        case .tab:
            sheet = nil
            selectedTab = entry.id
        case .sheet:
            sheet = target
        case .toolbar, .pushed:
            sheet = nil
            let tab = home ?? selectedTab
            if !tab.isEmpty { selectedTab = tab }
            var stack = resetStack ? [] : (paths[selectedTab] ?? [])
            stack.append(target)
            paths[selectedTab] = stack
        }
    }

    /// The stack of one tab, as a binding for its NavigationStack.
    func path(for tab: String) -> Binding<[ShellRoute]> {
        Binding(
            get: { self.paths[tab] ?? [] },
            set: { self.paths[tab] = $0 }
        )
    }
}
