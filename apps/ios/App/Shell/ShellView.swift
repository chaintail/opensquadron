import SwiftUI

/// The app frame: stock `TabView` (each tab a `NavigationStack`), standard navigation bar titles
/// and toolbars, pushed screens, system sheets and links. Every screen comes from the generated
/// registry; the shell names none of them. With no tab screen in the build it shows `StartSurface`.
struct ShellView: View {
    let layout: ShellLayout
    @StateObject private var nav: ShellNavigator
    @StateObject private var badges = ShellBadges()

    init(layout: ShellLayout, navigator: ShellNavigator? = nil) {
        self.layout = layout
        _nav = StateObject(wrappedValue: navigator ?? ShellNavigator(layout: layout))
    }

    var body: some View {
        GeometryReader { geo in
            content
                .environment(\.kitNarrow, geo.size.width <= 375)
        }
        .environmentObject(badges)
        .environmentObject(nav)
        .onOpenURL { url in _ = nav.openLink(url) }
        .kitSheet(item: $nav.sheet) { route in
            ShellScreen(route: route, layout: layout, nav: nav, inSheet: true)
                .environmentObject(badges)
                .environmentObject(nav)
        }
    }

    @ViewBuilder
    private var content: some View {
        if layout.tabs.isEmpty {
            StartSurface()
        } else if layout.tabs.count == 1, let only = layout.tabs.first {
            TabStack(tab: only, layout: layout, nav: nav)
        } else {
            TabView(selection: $nav.selectedTab) {
                ForEach(layout.tabs) { tab in
                    TabStack(tab: tab, layout: layout, nav: nav)
                        .tabItem {
                            if let glyph = tab.feature.glyph {
                                Label(tab.feature.title, systemImage: glyph.systemName)
                            } else {
                                Text(tab.feature.title)
                            }
                        }
                        .tag(tab.id)
                        .badge(badges.count(tab.id))
                        .accessibilityIdentifier("ios-tab-\(tab.id)")
                }
            }
        }
    }
}

/// One tab: a stock `NavigationStack` whose root screen is the tab's feature.
private struct TabStack: View {
    let tab: ShellEntry
    let layout: ShellLayout
    @ObservedObject var nav: ShellNavigator

    var body: some View {
        NavigationStack(path: nav.path(for: tab.id)) {
            ShellScreen(route: ShellRoute(pattern: tab.id), layout: layout, nav: nav, inSheet: false)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        if let header = layout.header {
                            header.anyHeader(nav)
                        } else {
                            HStack(spacing: 6) {
                                KitMark().frame(width: 20, height: 20)
                                KitWordmark()
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                    ToolbarItemGroup(placement: .navigationBarTrailing) {
                        ForEach(layout.toolbar) { item in
                            Button {
                                nav.open(item.feature.route)
                            } label: {
                                if let glyph = item.feature.glyph {
                                    Image(systemName: glyph.systemName)
                                }
                            }
                            .accessibilityLabel(item.feature.title)
                            .accessibilityIdentifier("shell-toolbar-\(item.id)")
                        }
                    }
                }
                .navigationDestination(for: ShellRoute.self) { route in
                    ShellScreen(route: route, layout: layout, nav: nav, inSheet: false)
                        .toolbar(.hidden, for: .tabBar)
                }
        }
    }
}

/// One screen framed with standard navigation title and accessibility identifier.
private struct ShellScreen: View {
    let route: ShellRoute
    let layout: ShellLayout
    let nav: ShellNavigator
    let inSheet: Bool

    var body: some View {
        if let entry = layout.entry(route.pattern) {
            let feature = entry.feature
            let screen = feature.anyScreen(route.args, nav)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier(feature.screenId)
            if inSheet {
                screen
            } else {
                screen
                    .navigationTitle(feature.barTitle(route.args))
                    .navigationBarTitleDisplayMode(.inline)
            }
        }
    }
}

/// Shown when the build has no tab screen: the unaltered brand mark centred at 40% of the safe
/// height on the system background, with the product name beneath it. No launch animation.
struct StartSurface: View {
    /// Mark centre as a fraction of the safe height.
    static let markCentre: CGFloat = 0.4

    var body: some View {
        GeometryReader { geo in
            let mark: CGFloat = 56
            VStack(spacing: 12) {
                KitMark().frame(width: mark, height: mark)
                KitWordmark()
            }
            .frame(maxWidth: .infinity)
            .padding(.top, max(0, geo.size.height * StartSurface.markCentre - mark / 2))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(Color(.systemBackground).ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("shell-start")
    }
}
