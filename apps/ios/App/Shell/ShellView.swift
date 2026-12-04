import SwiftUI

/// The app frame: tabs (each a navigation stack), the navigation bar's squadron header and toolbar
/// buttons, pushed screens, sheets and links. Every screen comes from the generated registry; the
/// shell names none of them. With no tab screen in the build it shows the start surface.
struct ShellView: View {
    let layout: ShellLayout
    @StateObject private var nav: ShellNavigator
    @StateObject private var badges = ShellBadges()

    init(layout: ShellLayout) {
        self.layout = layout
        _nav = StateObject(wrappedValue: ShellNavigator(layout: layout))
    }

    var body: some View {
        GeometryReader { geo in
            content
                .environment(\.kitNarrow, geo.size.width <= OSLayout.narrowMax)
        }
        .background(OSColor.Surface.base.ignoresSafeArea())
        .environmentObject(badges)
        .environmentObject(nav)
        .tint(OSColor.Text.primary)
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
                            Label {
                                Text(tab.feature.title)
                            } icon: {
                                if let glyph = tab.feature.glyph {
                                    Image(uiImage: glyph.templateImage(side: OSLayout.icon))
                                }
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

/// One tab: a navigation stack whose first screen is the tab's feature.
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
                            HStack(spacing: OSSpace.step2) {
                                KitMark().frame(width: OSLayout.iconSmall, height: OSLayout.iconSmall)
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
                                    KitGlyphView(glyph, size: OSLayout.icon)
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
        .toolbarBackground(OSColor.Surface.overlay, for: .tabBar)
        .toolbarBackground(.visible, for: .tabBar)
    }
}

/// One screen with the shell's frame around it: background, bar title, bar surface and test id.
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
                .background(OSColor.Surface.base.ignoresSafeArea())
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier(feature.screenId)
            if inSheet {
                screen
            } else {
                screen
                    .navigationTitle(feature.placement == .tab ? "" : feature.barTitle(route.args))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbarBackground(OSColor.Surface.overlay, for: .navigationBar)
            }
        }
    }
}

/// Shown only when the build has no tab screen: the mark centred at 40% of the safe height (as on
/// Android), the word mark `space.3` under it.
struct StartSurface: View {
    /// Mark centre as a fraction of the safe height.
    static let markCentre: CGFloat = 0.4

    var body: some View {
        GeometryReader { geo in
            let mark = OSLayout.icon * 2
            VStack(spacing: OSSpace.step3) {
                KitMark().frame(width: mark, height: mark)
                KitWordmark()
            }
            .frame(maxWidth: .infinity)
            .padding(.top, max(0, geo.size.height * StartSurface.markCentre - mark / 2))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(OSColor.Surface.base.ignoresSafeArea())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("shell-start")
    }
}
