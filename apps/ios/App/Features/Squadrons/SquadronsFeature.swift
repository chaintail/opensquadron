import SwiftUI

/// S03 Squadrons registered as a shell sheet and providing the navigation bar squadron switcher.
public struct SquadronsFeature: Feature, SquadronHeader {
    public init() {}

    public var route: String { "squadrons" }
    public var title: String { "Squadrons" }
    public var placement: Placement { .sheet }
    public var order: Int { 0 }
    public var screenId: String { "s03" }

    public func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        SquadronsFeatureHost(nav: nav)
    }

    public func header(_ nav: ShellNavigator) -> some View {
        SquadronHeaderButton(nav: nav)
    }
}

private struct SquadronsFeatureHost: View {
    @ObservedObject var nav: ShellNavigator
    @ObservedObject private var store = SquadronsStore.shared
    @ObservedObject private var identity = IdentityStore.shared

    var body: some View {
        SquadronsScreen(
            store: store,
            identity: identity,
            onSelectSquadron: { _ in
                nav.paths["home"] = []
                nav.open("home")
            },
            onClose: { nav.closeSheet() }
        )
    }
}

/// Compact navigation bar button displaying the active squadron name and approval threshold,
/// opening the S03 sheet on tap.
public struct SquadronHeaderButton: View {
    @ObservedObject private var nav: ShellNavigator
    @ObservedObject private var store: SquadronsStore

    public init(nav: ShellNavigator, store: SquadronsStore = .shared) {
        self.nav = nav
        self.store = store
    }

    public var body: some View {
        Button {
            nav.open("squadrons")
        } label: {
            if let current = store.currentRow {
                HStack(spacing: 6) {
                    VStack(spacing: 1) {
                        Text(current.displayName)
                            .kitText(OSType.squadName)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text(current.thresholdText)
                            .kitText(OSType.memberLine, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            } else {
                HStack(spacing: 6) {
                    KitMark().frame(width: 20, height: 20)
                    KitWordmark()
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(headerAccessibilityLabel)
        .accessibilityIdentifier("shell-squadron-header")
    }

    private var headerAccessibilityLabel: String {
        guard let current = store.currentRow else {
            return "OpenSquadron, switch squadron"
        }
        return "\(current.displayName), \(current.thresholdText), switch squadron"
    }
}
